import { createRemoteJWKSet, jwtVerify } from "jose";
import { recipientsFor, type Recipient } from "./recipients";

const FIREBASE_PROJECT_ID = "house-crm-pos-venda";
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);
const SITE_ORIGIN = "https://houseburgertx-beep.github.io";
const SITE_URL = `${SITE_ORIGIN}/gestao/`;
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const ALLOWED_ORIGINS = new Set([
  "https://houseburgertx-beep.github.io",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
]);

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

const FOLGAS_WORKER_URL = "https://house-folgas-notifications.brunohouse.workers.dev";
const TAKEAT_PUBLIC_API_BASE = "https://public-api.takeat.app";

let cachedTakeatMultistoreToken: { token: string; expiresAt: number } | null = null;

type EmailEnv = Env & {
  GOOGLE_SCRIPT_URL: string;
  GOOGLE_SCRIPT_SECRET: string;
  FOLGAS_WORKER_SECRET?: string;
  FOLGAS_NOTIFICATIONS?: Fetcher;
  TAKEAT_MULTISTORE_API_KEY?: string;
};

async function getTakeatMultistoreToken(env: EmailEnv, forceRefresh = false): Promise<string> {
  const apiKey = String(env.TAKEAT_MULTISTORE_API_KEY || "").trim();
  if (!apiKey) throw new Error("takeat_multistore_not_configured");
  const now = Date.now();
  if (!forceRefresh && cachedTakeatMultistoreToken && cachedTakeatMultistoreToken.expiresAt > now + 60000) {
    return cachedTakeatMultistoreToken.token;
  }
  const res = await fetch(`${TAKEAT_PUBLIC_API_BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "api_key", api_key: apiKey }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`takeat_oauth_http_${res.status}`);
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data?.access_token) throw new Error("takeat_oauth_missing_token");
  cachedTakeatMultistoreToken = {
    token: data.access_token,
    expiresAt: now + Math.max(60, Number(data.expires_in || 900)) * 1000,
  };
  return data.access_token;
}

type NotificationPayload = {
  eventId: string;
  title: string;
  message: string;
  details?: { label: string; value: string }[];
  kind?: string;
  unitId?: string;
  link?: string;
  severity?: "info" | "warning" | "danger" | "success";
};

type UploadPayload = {
  fileName: string;
  mimeType: string;
  base64: string;
  category: "documents" | "employee_photos" | "payment_proofs" | "task_attachments";
};

function corsHeaders(origin: string | null): HeadersInit {
  const allowed = isAllowedOrigin(origin) ? (origin as string) : SITE_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(body: object, status: number, origin: string | null): Response {
  return Response.json(body, { status, headers: corsHeaders(origin) });
}

function isValidNotification(value: unknown): value is NotificationPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.eventId === "string" && payload.eventId.length >= 3 && payload.eventId.length <= 160 &&
    typeof payload.title === "string" && payload.title.length >= 2 && payload.title.length <= 120 &&
    typeof payload.message === "string" && payload.message.length >= 2 && payload.message.length <= 1000 &&
    (payload.kind === undefined || (typeof payload.kind === "string" && payload.kind.length <= 60)) &&
    (payload.unitId === undefined || (typeof payload.unitId === "string" && payload.unitId.length <= 100)) &&
    (payload.details === undefined || (Array.isArray(payload.details) && payload.details.length <= 12 && payload.details.every((item) => item && typeof item.label === "string" && item.label.length <= 60 && typeof item.value === "string" && item.value.length <= 300))) &&
    (payload.link === undefined ||
      (typeof payload.link === "string" && payload.link.startsWith("/") && payload.link.length <= 300))
  );
}

function isValidUpload(value: unknown): value is UploadPayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.fileName === "string" && payload.fileName.length >= 1 && payload.fileName.length <= 180 &&
    typeof payload.mimeType === "string" && payload.mimeType.length >= 3 && payload.mimeType.length <= 120 &&
    typeof payload.base64 === "string" && payload.base64.length >= 1 && payload.base64.length <= 11200000 &&
    ["documents", "employee_photos", "payment_proofs", "task_attachments"].includes(String(payload.category))
  );
}

async function refreshDirectory(env: EmailEnv, authorization: string): Promise<Recipient[]> {
  const users: Recipient[] = [];
  let pageToken = "";
  do {
    const url = new URL(`https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/users`);
    url.searchParams.set("pageSize","100");
    if (pageToken) url.searchParams.set("pageToken",pageToken);
    const response = await fetch(url,{headers:{Authorization:authorization}});
    if (!response.ok) throw new Error("recipient_directory_unavailable");
    const result = await response.json() as {documents?:{name:string;fields?:Record<string,{stringValue?:string;booleanValue?:boolean}>}[];nextPageToken?:string};
    for (const document of result.documents || []) {
      const fields = document.fields || {};
      const email = fields.email?.stringValue || "";
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) users.push({id:document.name.split("/").pop()!,email,role:fields.role?.stringValue || "",unitId:fields.unitId?.stringValue || "",active:fields.active?.booleanValue !== false});
    }
    pageToken = result.nextPageToken || "";
  } while(pageToken);
  await env.NOTIFICATION_DIRECTORY.put("users",JSON.stringify(users));
  return users;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (character) => {
    const replacements: Record<string, string> = {
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
    };
    return replacements[character];
  });
}

async function verifyFirebaseToken(authorization: string | null): Promise<{ userId: string; email: string }> {
  if (!authorization?.startsWith("Bearer ")) throw new Error("missing_token");
  const token = authorization.slice(7);
  const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
    audience: FIREBASE_PROJECT_ID,
    issuer: FIREBASE_ISSUER,
    algorithms: ["RS256"],
  });
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!payload.sub || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("invalid_identity");
  return { userId: payload.sub, email };
}

async function callGoogleScript(env: EmailEnv, body: object): Promise<Record<string, unknown>> {
  if (!env.GOOGLE_SCRIPT_URL || !env.GOOGLE_SCRIPT_SECRET) throw new Error("google_script_not_configured");
  let response = await fetch(env.GOOGLE_SCRIPT_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: env.GOOGLE_SCRIPT_SECRET, ...body }),
    redirect: "manual",
  });
  for (let count = 0; count < 3 && [301, 302, 303, 307, 308].includes(response.status); count++) {
    const location = response.headers.get("Location");
    if (!location) throw new Error("google_script_invalid_response");
    const destination = new URL(location, env.GOOGLE_SCRIPT_URL);
    if (
      destination.protocol !== "https:" ||
      (destination.hostname !== "script.googleusercontent.com" && destination.hostname !== "script.google.com")
    ) {
      throw new Error("google_script_invalid_response");
    }
    // ContentService can briefly return 404 while its response becomes available.
    // Retry only the read: repeating the POST could create files or send emails twice.
    for (let attempt = 0; attempt < 4; attempt++) {
      response = await fetch(destination.toString(), { method: "GET", redirect: "manual", headers: { "Cache-Control": "no-cache" } });
      if (![404, 429, 500, 502, 503, 504].includes(response.status) || attempt === 3) break;
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    }
  }
  if (!response.ok) throw new Error(`google_script_http_${response.status}`);
  const text = await response.text();
  let result: Record<string, unknown>;
  try { result = JSON.parse(text); }
  catch { throw new Error("google_script_invalid_response"); }
  if (!result.ok) {
    const code = String(result.error || "google_script_failed");
    const details = typeof result.details === "string" && result.details.trim() ? `: ${result.details.trim().slice(0, 240)}` : "";
    throw new Error(`${code}${details}`);
  }
  return result;
}

async function sendEmail(env: EmailEnv, payload: NotificationPayload, recipients: string[]): Promise<void> {
  const destination = payload.link ? new URL(payload.link.slice(1), SITE_URL).toString() : SITE_URL;
  const accent = payload.severity === "danger" ? "#e11d48" : payload.severity === "warning" ? "#f59e0b" : payload.severity === "success" ? "#16a34a" : "#2563eb";
  const label = payload.severity === "danger" ? "URGENTE" : payload.severity === "warning" ? "ATENÇÃO" : payload.severity === "success" ? "CONCLUÍDO" : "INFORMAÇÃO";
  const sentAt = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Bahia",
    dateStyle: "long",
    timeStyle: "short",
  }).format(new Date());
  const html = `
    <div style="display:none;max-height:0;overflow:hidden;color:transparent">${escapeHtml(payload.message)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background-color:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#18181b">
      <tr><td align="center" style="padding:28px 12px">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:640px;background-color:#ffffff;border:1px solid #e4e4e7;overflow:hidden">
          <tr><td style="background-color:#ffffff;padding:26px 28px;border-bottom:1px solid #e4e4e7">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"><tr>
              <td width="64"><div style="width:48px;height:48px;line-height:48px;text-align:center;border-radius:12px;background-color:#172554;color:#ffffff;font-size:16px;font-weight:800">190</div></td>
              <td><div style="color:#172554;font-size:20px;font-weight:800;letter-spacing:.2px">HOUSE 190</div><div style="color:#71717a;font-size:12px;margin-top:3px">Financeiro e operações</div></td>
            </tr></table>
          </td></tr>
          <tr><td style="padding:30px 28px 28px">
            <div style="display:inline-block;background-color:${accent}18;color:${accent};border:1px solid ${accent}45;border-radius:999px;padding:6px 10px;font-size:10px;font-weight:800;letter-spacing:1px">${label}</div>
            <h1 style="color:#123c77;font-size:26px;line-height:1.25;margin:18px 0 20px;font-weight:600">${escapeHtml(payload.title)}</h1>
            <p style="color:#52525b;font-size:15px;line-height:1.65;margin:0 0 16px">Olá,</p>
            <p style="color:#52525b;font-size:15px;line-height:1.65;margin:0 0 24px">${escapeHtml(payload.message)}</p>
            <table width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #e4e4e7;border-collapse:collapse;margin-bottom:24px;font-size:14px">
              <thead><tr style="background-color:#f0f1f3"><th align="left" style="padding:12px 14px;color:#52525b;width:34%">Informação</th><th align="left" style="padding:12px 14px;color:#52525b">Detalhe</th></tr></thead>
              <tbody>${(payload.details?.length ? payload.details : [{label:"Registro",value:payload.title}]).map((item, index) => `<tr><td style="padding:12px 14px;border-top:1px solid #e4e4e7;color:#71717a">${escapeHtml(item.label)}</td><td style="padding:12px 14px;border-top:1px solid #e4e4e7;color:#27272a;word-break:break-word">${index === 0 ? `<a href="${escapeHtml(destination)}" style="color:#0878c9;text-decoration:none;font-weight:600">${escapeHtml(item.value)}</a>` : escapeHtml(item.value)}</td></tr>`).join("")}</tbody>
            </table>
            <table role="presentation" cellspacing="0" cellpadding="0" border="0"><tr><td bgcolor="#123c77" style="border-radius:6px">
              <a href="${escapeHtml(destination)}" style="display:inline-block;color:#ffffff;text-decoration:none;padding:13px 20px;font-size:14px;font-weight:600">Visualizar no sistema →</a>
            </td></tr></table>
            <p style="color:#71717a;font-size:14px;line-height:1.6;margin:28px 0 0">Atenciosamente,<br><strong style="color:#3f3f46">Equipe House 190</strong></p>
          </td></tr>
          <tr><td style="background-color:#fafafa;border-top:1px solid #eeeeee;padding:16px 28px;color:#71717a;font-size:11px;line-height:1.5">
            Enviado em ${escapeHtml(sentAt)} · HOUSE 190<br>Este é um aviso automático do sistema de gestão.
          </td></tr>
        </table>
      </td></tr>
    </table>`;
  await callGoogleScript(env, {
    action: "email",
    to: recipients,
    subject: `[HOUSE 190] ${payload.title}`,
    html,
    text: `${payload.title}\n\n${payload.message}\n\n${(payload.details || []).map((item) => `${item.label}: ${item.value}`).join("\n")}\n\n${destination}`,
  });
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer as ArrayBuffer;
}

export default {
  async fetch(request, env): Promise<Response> {
    const origin = request.headers.get("Origin");
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: isAllowedOrigin(origin) ? 204 : 403,
        headers: corsHeaders(origin),
      });
    }
    if (!isAllowedOrigin(origin)) return jsonResponse({ error: "origin_not_allowed" }, 403, origin);
    const url = new URL(request.url);
    if (request.method !== "POST" || !["/notifications/email", "/notifications/directory", "/files/upload", "/files/download", "/sheets/sync", "/cash-event-relay", "/takeat/cash-flows"].includes(url.pathname)) {
      return jsonResponse({ error: "not_found" }, 404, origin);
    }
    const contentLength = Number(request.headers.get("Content-Length") || "0");
    const maxRequestSize = ["/files/upload", "/sheets/sync"].includes(url.pathname) ? 11250000 : 8192;
    if (contentLength > maxRequestSize) {
      return jsonResponse({ error: "payload_too_large", message: "O arquivo ultrapassa o limite de 8 MB permitido para o Google Drive." }, 413, origin);
    }

    let verifiedUser: { userId: string; email: string };
    try {
      verifiedUser = await verifyFirebaseToken(request.headers.get("Authorization"));
    } catch {
      return jsonResponse({ error: "unauthorized", message: "Sessão expirada. Atualize a página ou faça login novamente." }, 401, origin);
    }

    let payload: unknown;
    try { payload = await request.json(); } catch { return jsonResponse({ error: "invalid_json" }, 400, origin); }

    try {
      if (url.pathname === "/notifications/directory") {
        const users = await refreshDirectory(env,request.headers.get("Authorization")!);
        return jsonResponse({ok:true,count:users.length},200,origin);
      }
      if (url.pathname === "/notifications/email") {
        if (!isValidNotification(payload)) return jsonResponse({ error: "invalid_payload" }, 400, origin);
        const directory = await env.NOTIFICATION_DIRECTORY.get<Recipient[]>("users","json") || await refreshDirectory(env,request.headers.get("Authorization")!);
        const actor = directory.find((user) => user.id === verifiedUser.userId);
        if (!actor?.active) return jsonResponse({error:"inactive_user"},403,origin);
        if (actor.role === "manager" && payload.unitId !== actor.unitId) return jsonResponse({error:"unit_not_allowed"},403,origin);
        if (actor.role === "manager" && !["task_created","task_completed","cash_closing","pix_request"].includes(payload.kind || "")) return jsonResponse({error:"event_not_allowed"},403,origin);
        if (actor.role === "operator" && (payload.unitId !== actor.unitId || !["cash_closing","pix_request"].includes(payload.kind || ""))) return jsonResponse({error:"event_not_allowed"},403,origin);
        const recipients = recipientsFor(directory,payload);
        if (!recipients.length) throw new Error("recipient_directory_unavailable");
        await sendEmail(env, payload, recipients);
        console.log(JSON.stringify({ event: "email_sent", eventId: payload.eventId, userId: verifiedUser.userId, recipients: recipients.length }));
        return jsonResponse({ ok: true }, 200, origin);
      }

      if (url.pathname === "/files/upload") {
        if (!isValidUpload(payload)) {
          return jsonResponse({ error: "invalid_payload", message: "Arquivo inválido ou formato não suportado para envio ao Google Drive." }, 400, origin);
        }
        if (Math.floor(payload.base64.length * 0.75) > MAX_FILE_BYTES) {
          return jsonResponse({ error: "file_too_large", message: "O arquivo ultrapassa o limite de 8 MB permitido para o Google Drive." }, 413, origin);
        }
        const result = await callGoogleScript(env, { action: "upload", ...payload, userId: verifiedUser.userId });
        return jsonResponse({ ok: true, fileId: result.fileId, fileName: result.fileName, mimeType: result.mimeType, size: result.size }, 200, origin);
      }

      if (url.pathname === "/sheets/sync") {
        const syncPayload = payload as { tables?: Record<string, unknown[]>; operation?: string; details?: string };
        if (!syncPayload || typeof syncPayload !== "object" || !syncPayload.tables) {
          return jsonResponse({ error: "invalid_payload" }, 400, origin);
        }
        const result = await callGoogleScript(env, {
          action: "sync_sheets",
          tables: syncPayload.tables,
          operation: syncPayload.operation || "upsert_batch",
          details: syncPayload.details,
          userId: verifiedUser.userId,
          userEmail: verifiedUser.email,
        });
        return jsonResponse(result, 200, origin);
      }

      const download = payload as { fileId?: unknown };
      if (url.pathname === "/cash-event-relay") {
        const p = payload as Record<string, unknown>;
        const {
          eventKind,
          unitId,
          unitName,
          operatorName,
          date,
          difference,
          revenueTotal,
          countedTotal,
          shift,
          closingId,
          returnReason,
          reviewedBy,
          isResubmission,
          channelBreakdown,
        } = p;
        if (!eventKind || !unitId) return jsonResponse({ error: "missing_fields" }, 400, origin);
        if (!env.FOLGAS_WORKER_SECRET) {
          console.log(JSON.stringify({ event: "cash_relay_skipped", reason: "FOLGAS_WORKER_SECRET_not_configured", userId: verifiedUser.userId }));
          return jsonResponse({ ok: false, skipped: true, reason: "not_configured" }, 503, origin);
        }
        try {
          const relayPayload = {
            eventKind,
            unitId,
            unitName,
            operatorName,
            date,
            difference,
            revenueTotal,
            countedTotal,
            shift,
            closingId,
            returnReason,
            reviewedBy,
            isResubmission,
            channelBreakdown,
          };
          const relayRequest = new Request(`${FOLGAS_WORKER_URL}/cash-notify`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Service-Token": env.FOLGAS_WORKER_SECRET,
            },
            body: JSON.stringify(relayPayload),
          });
          const viaBinding = Boolean(env.FOLGAS_NOTIFICATIONS);
          const folgasRes = env.FOLGAS_NOTIFICATIONS
            ? await env.FOLGAS_NOTIFICATIONS.fetch(relayRequest)
            : await fetch(relayRequest, { signal: AbortSignal.timeout(25000) });

          if (!folgasRes.ok) {
            const errText = await folgasRes.text().catch(() => "");
            console.error(JSON.stringify({
              event: "cash_relay_failed",
              viaBinding,
              status: folgasRes.status,
              body: errText.slice(0, 300),
              eventKind,
              unitId,
              userId: verifiedUser.userId,
            }));
            return jsonResponse(
              { ok: false, folgas_error: folgasRes.status, details: errText.slice(0, 200) },
              502,
              origin
            );
          }

          const result = (await folgasRes.json().catch(() => ({}))) as Record<string, unknown>;
          console.log(JSON.stringify({
            event: "cash_relay_sent",
            viaBinding,
            eventKind,
            unitId,
            userId: verifiedUser.userId,
            ...result,
          }));
          return jsonResponse({ ok: true, ...result }, 200, origin);
        } catch (relayErr) {
          const reason = relayErr instanceof Error ? relayErr.message : String(relayErr || "unknown");
          console.error(JSON.stringify({ event: "cash_relay_error", reason, eventKind, unitId, userId: verifiedUser.userId }));
          return jsonResponse({ ok: false, reason: "relay_failed", details: reason.slice(0, 200) }, 502, origin);
        }
      }

      if (url.pathname === "/takeat/cash-flows") {
        const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
        const restaurantId = String(p.restaurantId || "").trim();
        const startDate = String(p.startDate || "").trim();
        const endDate = String(p.endDate || "").trim();
        const isEarning = p.isEarning === true || p.isEarning === "true";
        const dateType = p.dateType === "competence_date" ? "competence_date" : "due_date";
        const offset = Math.max(0, Math.floor(Number(p.offset || 0) || 0));

        if (!/^\d{4,10}$/.test(restaurantId) || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
          return jsonResponse({ error: "invalid_takeat_params" }, 400, origin);
        }

        const qs = new URLSearchParams({
          restaurant_id: restaurantId,
          start_date: startDate,
          end_date: endDate,
          is_earning: isEarning ? "true" : "false",
          date_type: dateType,
          offset: String(offset),
        });

        try {
          let takeatToken = await getTakeatMultistoreToken(env);
          let upRes = await fetch(`${TAKEAT_PUBLIC_API_BASE}/v1/financial/cash-flows?${qs.toString()}`, {
            headers: { Authorization: `Bearer ${takeatToken}`, Accept: "application/json" },
            signal: AbortSignal.timeout(15000),
          });
          if (upRes.status === 401) {
            takeatToken = await getTakeatMultistoreToken(env, true);
            upRes = await fetch(`${TAKEAT_PUBLIC_API_BASE}/v1/financial/cash-flows?${qs.toString()}`, {
              headers: { Authorization: `Bearer ${takeatToken}`, Accept: "application/json" },
              signal: AbortSignal.timeout(15000),
            });
          }
          const bodyJson = await upRes.json().catch(() => null);
          if (!upRes.ok) {
            return jsonResponse(
              { error: "takeat_upstream_error", status: upRes.status, details: bodyJson },
              upRes.status === 403 || upRes.status === 404 ? upRes.status : 502,
              origin
            );
          }
          return jsonResponse(bodyJson || {}, 200, origin);
        } catch (tkErr) {
          const reason = tkErr instanceof Error ? tkErr.message : String(tkErr || "unknown");
          return jsonResponse({ error: "takeat_proxy_failed", reason }, 502, origin);
        }
      }

      if (typeof download?.fileId !== "string" || !/^[a-zA-Z0-9_-]{10,200}$/.test(download.fileId)) {
        return jsonResponse({ error: "invalid_file_id" }, 400, origin);
      }
      const result = await callGoogleScript(env, { action: "download", fileId: download.fileId, userId: verifiedUser.userId });
      if (typeof result.base64 !== "string") throw new Error("download_missing_content");
      const bytes = decodeBase64(result.base64);
      const fileName = String(result.fileName || "arquivo").replace(/[\r\n"]/g, "_");
      return new Response(bytes, {
        status: 200,
        headers: {
          ...corsHeaders(origin),
          "Content-Type": String(result.mimeType || "application/octet-stream"),
          "Content-Disposition": `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        },
      });
    } catch (error) {
      console.error(JSON.stringify({ event: "service_error", reason: error instanceof Error ? error.message : "unknown", userId: verifiedUser.userId }));
      const reason = error instanceof Error ? error.message : "unknown";
      const baseReason = reason.split(":")[0].trim();
      const extraDetails = reason.includes(":") ? reason.slice(reason.indexOf(":") + 1).trim() : "";
      const messages: Record<string, string> = {
        recipient_directory_unavailable: "Não foi possível atualizar os destinatários. Abra o sistema com uma conta da diretoria para sincronizar os usuários.",
        google_script_not_configured: "A conexão com o Google Apps Script não está configurada.",
        google_script_invalid_response: "O Google Apps Script não retornou uma resposta válida. Verifique a publicação do aplicativo e suas permissões.",
        unauthorized: "A chave de conexão entre o serviço e o Google Apps Script não confere.",
        daily_quota_exceeded: "O limite diário de envio de e-mails do Google foi atingido.",
        request_failed: "O Google Apps Script falhou. Verifique suas execuções e autorizações do Gmail e Google Drive.",
        invalid_action: "O Google Apps Script em execução ainda não possui a ação solicitada. Atualize o Code.gs no Apps Script.",
        file_not_managed: "O arquivo solicitado não pertence à pasta gerenciada do Google Drive.",
      };
      const baseMsg = messages[reason] || messages[baseReason];
      const displayMessage = baseMsg
        ? (extraDetails ? `${baseMsg} (${extraDetails})` : baseMsg)
        : `O Google Apps Script retornou erro: ${reason}.`;
      return jsonResponse({ error: "service_unavailable", reason, message: displayMessage }, 503, origin);
    }
  },
} satisfies ExportedHandler<EmailEnv>;
