import { store as managementStore } from "@/services/store";
import { getDefaultTakeatCredentials } from "@/config/takeatCredentials";
import { authenticateTakeat, fetchTakeatGeneralCards } from "@/services/takeatService";

export type CostCenterKey =
  | "bebida"
  | "embalagem"
  | "mPrima"
  | "cProducao"
  | "suco"
  | "outros";

export interface ChannelBreakdown {
  table: number;
  delivery: number;
  ifood: number;
  balcony: number;
}

export interface OfficialRevenueResult {
  total: number;
  channels: ChannelBreakdown;
}

export interface CostCenterItem {
  id: number;
  storeId: string;
  storeName: string;
  description: string;
  value: number;
  dueDate: string;
  competenceDate: string;
  category: string;
  provider: string;
  paid: boolean;
  costCenterKey: CostCenterKey;
}

export interface CostCenterSubcategory {
  rawCategory: string;
  label: string;
  total: number;
  items: CostCenterItem[];
}

export interface CostCenterData {
  key: CostCenterKey;
  label: string;
  total: number;
  percent: number;
  isCmvDefault: boolean;
  items: CostCenterItem[];
  subcategories: CostCenterSubcategory[];
}

export interface StoreResult {
  storeId: string;
  storeName: string;
  faturamento: number;
  totalInsumos: number;
  cmvPercent: number;
  costCenters: Record<CostCenterKey, CostCenterData>;
  items: CostCenterItem[];
  channels?: ChannelBreakdown;
}

export interface CmvApiResponse {
  success: boolean;
  period: { startDate: string; endDate: string };
  dateType: "due_date" | "competence_date";
  unitId: string;
  isConsolidated: boolean;
  summary: {
    faturamento: number;
    totalInsumos: number;
    allExpensesTotal: number;
    cmvPercent: number;
    costCenters: Record<CostCenterKey, CostCenterData>;
    channels?: ChannelBreakdown;
  };
  stores: StoreResult[];
}

export const TAKEAT_STORES: Record<string, { id: string; name: string }> = {
  eunapolis: { id: "97686", name: "House 190 Eunápolis" },
  teixeira: { id: "94485", name: "House 190 Hamburgueria" },
  foodpark: { id: "92142", name: "House Food Park" },
  central: { id: "121908", name: "Central Alimentos" },
  tios: { id: "166711", name: "Tios Rockets Pizzaria" },
};

let cachedToken: { token: string; expiresAt: number } | null = null;
const cachedPdvStoreTokens = new Map<string, { token: string; expiresAt: number }>();

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function normalizeMatchText(value: string): string {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s*:\s*/g, ": ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeTakeatCategoryName(rawCategory: string = ""): string {
  const cleaned = String(rawCategory || "")
    .replace(/\s*:\s*/g, ": ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "Sem categoria";
}

export function isoToBahiaDate(value: string | null | undefined): string {
  const raw = String(value || "").trim();
  if (!raw) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw.slice(0, 10);
  // America/Bahia é UTC-3 fixo o ano inteiro (sem horário de verão)
  return new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 10);
}

export async function getTakeatAccessToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt > now + 60000) {
    return cachedToken.token;
  }

  if (typeof window !== "undefined") {
    try {
      const saved = localStorage.getItem("takeat_access_token");
      const exp = localStorage.getItem("takeat_token_exp");
      if (saved && exp && Number(exp) > now + 60000) {
        cachedToken = { token: saved, expiresAt: Number(exp) };
        return saved;
      }
    } catch {}
  }

  const apiKey =
    process.env.NEXT_PUBLIC_TAKEAT_API_KEY ||
    process.env.TAKEAT_API_KEY ||
    "tk_live_83cf34_0d5e44ebf3c422b2eefe9a6da7cd54975c43f18067e71a2ec8c1983fc42fe4ce";

  const body = new URLSearchParams({
    grant_type: "api_key",
    api_key: apiKey.trim(),
  });

  const response = await fetch("https://public-api.takeat.app/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Falha ao obter token Takeat: ${response.status} - ${errorText}`);
  }

  const data = await response.json();
  const expiresInMs = (data.expires_in || 900) * 1000;
  cachedToken = {
    token: data.access_token,
    expiresAt: now + expiresInMs,
  };

  if (typeof window !== "undefined") {
    try {
      localStorage.setItem("takeat_access_token", data.access_token);
      localStorage.setItem("takeat_token_exp", String(now + expiresInMs));
    } catch {}
  }

  return data.access_token;
}

async function getTakeatPdvToken(storeSlug: string): Promise<string | null> {
  const creds = getDefaultTakeatCredentials(storeSlug);
  if (!creds) return null;

  const now = Date.now();
  const cached = cachedPdvStoreTokens.get(storeSlug);
  if (cached && cached.expiresAt > now + 60000) {
    return cached.token;
  }

  if (creds.token) {
    cachedPdvStoreTokens.set(storeSlug, {
      token: creds.token,
      expiresAt: now + 15 * 60 * 1000,
    });
    return creds.token;
  }

  if (creds.email && creds.password) {
    try {
      const auth = await authenticateTakeat(creds.email, creds.password);
      if (auth?.token) {
        cachedPdvStoreTokens.set(storeSlug, {
          token: auth.token,
          expiresAt: now + 20 * 60 * 1000,
        });
        return auth.token;
      }
    } catch {}
  }

  return null;
}

/**
 * Classifica cada despesa respeitando 100% o Centro de Custo oficial cadastrado na Takeat.
 *
 * REGRA CRÍTICA DE FIDELIDADE:
 * - Quando o lançamento possui um Centro de Custo explícito na Takeat (ex.: "Insumos: Matéria Prima",
 *   "Insumos: Embalagem", "Insumos: Bebida", "Insumos: Suco", "Insumos: Central de Produção"),
 *   NUNCA sobrescrevemos pelo nome do fornecedor (ex.: fornecedor "CENTRAL DE PRODUÇÃO" vendendo
 *   Matéria Prima ou Embalagem) nem por palavras soltas na descrição.
 * - Heurísticas em descrição/fornecedor só são usadas se a categoria vier vazia ou genérica ("Insumos").
 */
export function classifyCostCenter(
  rawCategory: string = "",
  description: string = "",
  provider: string = ""
): CostCenterKey {
  const cat = normalizeMatchText(rawCategory);
  const parts = cat.split(":").map((p) => p.trim()).filter(Boolean);
  const group = parts.length > 1 ? parts[0] : "";
  const sub = parts.length > 1 ? parts[parts.length - 1] : cat;

  // 1. Centros de custo explícitos na Takeat (fidelidade absoluta à categoria oficial)
  if (cat && cat !== "sem categoria" && cat !== "insumos") {
    // 1.1 SUCO
    if (sub === "suco" || sub === "sucos" || cat.includes("suco")) {
      return "suco";
    }

    // 1.2 CENTRAL DE PRODUÇÃO (somente quando o CENTRO DE CUSTO for Central de Produção)
    if (
      sub === "central de producao" ||
      sub === "c producao" ||
      sub === "c. producao" ||
      sub === "central alimentos" ||
      sub === "central" ||
      sub === "producao" ||
      cat.includes("central de producao") ||
      cat.includes("c producao") ||
      cat.includes("c. producao") ||
      cat.includes("central alimentos")
    ) {
      return "cProducao";
    }

    // 1.3 BEBIDA
    if (
      sub === "bebida" ||
      sub === "bebidas" ||
      sub.includes("bebida") ||
      sub.includes("refrigerante") ||
      sub.includes("cerveja") ||
      sub.includes("destilado") ||
      group === "bebidas" ||
      group === "refrigerante" ||
      cat.includes("produtos para revendas: refrigerante") ||
      cat.includes("produtos para revendas: bebida")
    ) {
      return "bebida";
    }

    // 1.4 EMBALAGEM
    if (
      sub === "embalagem" ||
      sub === "embalagens" ||
      sub.includes("embalag")
    ) {
      return "embalagem";
    }

    // 1.5 MATÉRIA PRIMA (insumos diretos de cozinha / alimentos)
    if (
      sub === "materia prima" ||
      sub.includes("materia prima") ||
      cat.includes("fornecedores: carne") ||
      cat.includes("fornecedores: bacon") ||
      cat.includes("fornecedores: batata") ||
      cat.includes("fornecedores: frango") ||
      cat.includes("fornecedores: queijo") ||
      cat.includes("fornecedores: materia prima") ||
      group === "frango" ||
      group === "keijo" ||
      group === "katupiri" ||
      (group === "insumos" &&
        !sub.includes("limpeza") &&
        !sub.includes("escritorio") &&
        !sub.includes("utensilio"))
    ) {
      return "mPrima";
    }

    // Qualquer outra categoria explícita cadastrada na Takeat (Motoboy, Aluguel, Taxa iFood, Limpeza, etc.)
    return "outros";
  }

  // 2. Fallback apenas para lançamentos sem subcategoria (categoria vazia ou genérica "Insumos")
  const desc = normalizeMatchText(description);
  const prov = normalizeMatchText(provider);

  if (desc.includes("suco")) return "suco";
  if (
    desc.includes("central de producao") ||
    desc.includes("c producao") ||
    prov.includes("central de producao") ||
    prov.includes("central alimentos")
  ) {
    return "cProducao";
  }
  if (
    desc.includes("refrigerante") ||
    desc.includes("cerveja") ||
    desc.includes("cachaca") ||
    desc.includes("agua mineral")
  ) {
    return "bebida";
  }
  if (
    desc.includes("embalagem") ||
    desc.includes("copo") ||
    desc.includes("sacola") ||
    desc.includes("caixa scooby") ||
    desc.includes("pote") ||
    desc.includes("pazinha")
  ) {
    return "embalagem";
  }
  if (cat === "insumos") return "mPrima";

  return "outros";
}

/**
 * Divide intervalos longos em fatias de até 80 dias para não estourar
 * a limitação de 92 dias imposta pela Takeat API (max_interval_limit).
 */
function splitDateInterval(startStr: string, endStr: string, maxDays = 80): Array<{ start: string; end: string }> {
  const dStart = new Date(startStr + "T12:00:00Z");
  const dEnd = new Date(endStr + "T12:00:00Z");
  if (isNaN(dStart.getTime()) || isNaN(dEnd.getTime()) || dStart > dEnd) {
    return [{ start: startStr, end: endStr }];
  }

  const diffDays = Math.ceil((dEnd.getTime() - dStart.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays <= maxDays) {
    return [{ start: startStr, end: endStr }];
  }

  const slices: Array<{ start: string; end: string }> = [];
  let curStart = new Date(dStart);

  while (curStart <= dEnd) {
    let curEnd = new Date(curStart);
    curEnd.setUTCDate(curEnd.getUTCDate() + maxDays - 1);
    if (curEnd > dEnd) {
      curEnd = new Date(dEnd);
    }

    slices.push({
      start: curStart.toISOString().split("T")[0],
      end: curEnd.toISOString().split("T")[0],
    });

    curStart = new Date(curEnd);
    curStart.setUTCDate(curStart.getUTCDate() + 1);
  }

  return slices;
}

export function computeSubcategories(items: CostCenterItem[]): CostCenterSubcategory[] {
  const map = new Map<string, { label: string; total: number; items: CostCenterItem[] }>();
  for (const it of items) {
    const raw = normalizeTakeatCategoryName(it.category);
    let clean = raw;
    if (clean.includes(":")) {
      const parts = clean.split(":");
      clean = parts[parts.length - 1].trim();
    }
    if (!map.has(raw)) {
      map.set(raw, { label: clean || raw, total: 0, items: [] });
    }
    const entry = map.get(raw)!;
    entry.total = round2(entry.total + it.value);
    entry.items.push(it);
  }
  return Array.from(map.entries())
    .map(([rawCategory, data]) => ({
      rawCategory,
      label: data.label,
      total: round2(data.total),
      items: data.items,
    }))
    .sort((a, b) => b.total - a.total);
}

export function createEmptyCostCenters(): Record<CostCenterKey, CostCenterData> {
  return {
    bebida: {
      key: "bebida",
      label: "Bebida",
      total: 0,
      percent: 0,
      isCmvDefault: true,
      items: [],
      subcategories: [],
    },
    embalagem: {
      key: "embalagem",
      label: "Embalagem",
      total: 0,
      percent: 0,
      isCmvDefault: true,
      items: [],
      subcategories: [],
    },
    mPrima: {
      key: "mPrima",
      label: "M Prima",
      total: 0,
      percent: 0,
      isCmvDefault: true,
      items: [],
      subcategories: [],
    },
    cProducao: {
      key: "cProducao",
      label: "C Produção",
      total: 0,
      percent: 0,
      isCmvDefault: true,
      items: [],
      subcategories: [],
    },
    suco: {
      key: "suco",
      label: "Suco",
      total: 0,
      percent: 0,
      isCmvDefault: false,
      items: [],
      subcategories: [],
    },
    outros: {
      key: "outros",
      label: "Outras Despesas",
      total: 0,
      percent: 0,
      isCmvDefault: false,
      items: [],
      subcategories: [],
    },
  };
}

/**
 * Converte intervalo de datas YYYY-MM-DD para o intervalo ISO oficial da Bahia (America/Bahia, UTC-03:00)
 * das 00:00:00.000 do dia inicial até 23:59:59.999 do dia final, idêntico ao relatório do Gestor Takeat.
 */
export function toBahiaReportIsoRange(startStr: string, endStr: string): { startIso: string; endIso: string } {
  const [sY, sM, sD] = startStr.split("-").map(Number);
  const [eY, eM, eD] = endStr.split("-").map(Number);
  const startUtc = new Date(Date.UTC(sY, sM - 1, sD, 3, 0, 0, 0));
  const endUtc = new Date(Date.UTC(eY, eM - 1, eD + 1, 2, 59, 59, 999));
  return {
    startIso: startUtc.toISOString(),
    endIso: endUtc.toISOString(),
  };
}

/**
 * Busca o faturamento 100% oficial e fiel da Takeat via relatório de vendas (general-cards),
 * exatamente idêntico ao painel oficial do Gestor Takeat (https://gestor.takeat.app/reports/main).
 */
export async function fetchTakeatStoreOfficialRevenue(
  storeSlug: string,
  startDate: string,
  endDate: string
): Promise<OfficialRevenueResult | null> {
  // Central de Produção é centro de custos/fornecedor interno, não possui vendas ao consumidor
  if (storeSlug === "central") {
    return {
      total: 0,
      channels: { table: 0, delivery: 0, ifood: 0, balcony: 0 },
    };
  }

  const creds = getDefaultTakeatCredentials(storeSlug);
  if (!creds || (!creds.token && !creds.password)) {
    return null;
  }

  try {
    const { startIso, endIso } = toBahiaReportIsoRange(startDate, endDate);
    const report = await fetchTakeatGeneralCards(creds, startIso, endIso);

    if (report?.payment_without_tax) {
      const p = report.payment_without_tax;
      const table = parseFloat(String(p.table ?? "0")) || 0;
      const delivery = parseFloat(String(p.delivery_takeat ?? "0")) || 0;
      const ifood = parseFloat(String(p.ifood ?? "0")) || 0;
      const balcony = parseFloat(String(p.balcony ?? "0")) || 0;

      let total = 0;
      if (p.client !== undefined && p.client !== null) {
        total = parseFloat(String(p.client)) || 0;
      }
      if (total <= 0) {
        total = table + delivery + ifood + balcony;
      }

      return {
        total: round2(total),
        channels: {
          table: round2(table),
          delivery: round2(delivery),
          ifood: round2(ifood),
          balcony: round2(balcony),
        },
      };
    }
  } catch (err) {
    console.warn(`[CMV] Falha ao consultar faturamento fiel de ${storeSlug} via general-cards:`, err);
  }

  return null;
}

/**
 * Busca lançamentos financeiros (saídas) diretamente do backend oficial do Gestor Takeat
 * (backend-pdv-2.takeat.app/restaurants/cash-flows) usando exatamente o fuso da Bahia (UTC-3),
 * garantindo 100% de paridade com o painel oficial do Gestor Takeat.
 */
async function fetchTakeatPdvStoreExpenses(
  store: { id: string; name: string; slugKey: string },
  slices: Array<{ start: string; end: string }>,
  dateType: "due_date" | "competence_date"
): Promise<CostCenterItem[] | null> {
  let token = await getTakeatPdvToken(store.slugKey);
  if (!token) return null;

  const creds = getDefaultTakeatCredentials(store.slugKey);
  const bases = ["https://backend-pdv-2.takeat.app", "https://backend-pdv.takeat.app"];
  const collected: CostCenterItem[] = [];
  const seenIds = new Set<string>();

  for (const slice of slices) {
    const { startIso, endIso } = toBahiaReportIsoRange(slice.start, slice.end);
    const params = new URLSearchParams({
      start_date: startIso,
      end_date: endIso,
      date_type: dateType,
    });

    let sliceData: any = null;

    for (const base of bases) {
      const url = `${base}/restaurants/cash-flows?${params.toString()}`;
      try {
        let res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
        if (res.status === 401 && creds?.email && creds?.password) {
          cachedPdvStoreTokens.delete(store.slugKey);
          const fresh = await authenticateTakeat(creds.email, creds.password).catch(() => null);
          if (fresh?.token) {
            token = fresh.token;
            cachedPdvStoreTokens.set(store.slugKey, {
              token,
              expiresAt: Date.now() + 20 * 60 * 1000,
            });
            res = await fetch(url, {
              headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
            });
          }
        }
        if (res.ok) {
          sliceData = await res.json();
          break;
        }
      } catch {
        // tenta cluster secundário
      }
    }

    if (!sliceData || !Array.isArray(sliceData.cash_flows)) {
      return null;
    }

    for (const item of sliceData.cash_flows) {
      if (!item || item.is_earning || item.deleted_at) continue;
      if (item.counts_for_result === false) continue;

      const children =
        Array.isArray(item.cash_flows) && item.cash_flows.length > 0
          ? item.cash_flows
          : Array.isArray(item.items) && item.items.length > 0
            ? item.items
            : null;
      const targetList = children || [item];

      for (const target of targetList) {
        if (!target || target.deleted_at || target.is_earning) continue;
        if (target.counts_for_result === false) continue;

        const val = parseFloat(String(target.value ?? "0"));
        if (isNaN(val) || val <= 0) continue;

        const itemId = Number(target.id || item.id || 0);
        const dedupKey = itemId ? `${store.id}:${itemId}` : `${store.id}:${target.description}:${val}:${target.due_date}`;
        if (seenIds.has(dedupKey)) continue;
        seenIds.add(dedupKey);

        const catSubObj = target.cash_flow_category_subcategory || item.cash_flow_category_subcategory;
        const catGroup = String(catSubObj?.cash_flow_category?.name || "").trim();
        const catSub = String(catSubObj?.cash_flow_subcategory?.name || "").trim();
        const rawCategory = normalizeTakeatCategoryName(
          catGroup && catSub
            ? `${catGroup}: ${catSub}`
            : target.text || target.category || item.text || item.category || catSub || catGroup || ""
        );

        const desc = String(target.description || item.description || "").trim();
        const prov = String(
          target.provider?.name ||
            target.provider?.fantasy_name ||
            target.provider_name ||
            item.provider?.name ||
            item.provider?.fantasy_name ||
            item.provider_name ||
            ""
        ).trim();

        const matchedKey = classifyCostCenter(rawCategory, desc, prov);

        collected.push({
          id: itemId,
          storeId: store.id,
          storeName: store.name,
          description: desc || "Sem descrição",
          value: round2(val),
          dueDate: isoToBahiaDate(target.due_date || item.due_date),
          competenceDate: isoToBahiaDate(target.competence_date || item.competence_date),
          category: rawCategory,
          provider: prov,
          paid: Boolean(target.paid !== undefined ? target.paid : item.paid),
          costCenterKey: matchedKey,
        });
      }
    }
  }

  return collected;
}

/**
 * Fallback via API Pública Multilojas (usada para unidades sem login PDV local, como Central e Tios).
 */
async function fetchTakeatPublicApiStoreExpenses(
  token: string,
  store: { id: string; name: string },
  slices: Array<{ start: string; end: string }>,
  dateType: "due_date" | "competence_date"
): Promise<CostCenterItem[]> {
  const collected: CostCenterItem[] = [];
  const seenIds = new Set<string>();

  for (const slice of slices) {
    let offset = 0;

    while (true) {
      const expParams = new URLSearchParams({
        restaurant_id: store.id,
        start_date: slice.start,
        end_date: slice.end,
        is_earning: "false",
        date_type: dateType,
        offset: offset.toString(),
      });

      const expRes = await fetch(
        `https://public-api.takeat.app/v1/financial/cash-flows?${expParams.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );

      if (!expRes.ok) break;

      const expData = await expRes.json();
      const flows: any[] = Array.isArray(expData.cash_flows) ? expData.cash_flows : [];

      for (const item of flows) {
        if (!item || item.counts_for_result === false || item.deleted_at) continue;

        const hasChildren = Array.isArray(item.items) && item.items.length > 0;
        const targetList = hasChildren ? item.items : [item];

        for (const target of targetList) {
          if (!target || target.counts_for_result === false || target.deleted_at) continue;

          const val = parseFloat(String(target.value ?? "0"));
          if (isNaN(val) || val <= 0) continue;

          const itemId = Number(target.id || item.id || 0);
          const dedupKey = itemId ? `${store.id}:${itemId}` : `${store.id}:${target.description}:${val}:${target.due_date}`;
          if (seenIds.has(dedupKey)) continue;
          seenIds.add(dedupKey);

          const rawCategory = normalizeTakeatCategoryName(target.category || item.category || "");
          const desc = String(target.description || item.description || "").trim();
          const prov = String(
            target.provider_name ||
              item.provider_name ||
              target.provider?.name ||
              item.provider?.name ||
              ""
          ).trim();

          const matchedKey = classifyCostCenter(rawCategory, desc, prov);

          collected.push({
            id: itemId,
            storeId: store.id,
            storeName: store.name,
            description: desc || "Sem descrição",
            value: round2(val),
            dueDate: isoToBahiaDate(target.due_date || item.due_date),
            competenceDate: isoToBahiaDate(target.competence_date || item.competence_date),
            category: rawCategory,
            provider: prov,
            paid: Boolean(target.paid !== undefined ? target.paid : item.paid),
            costCenterKey: matchedKey,
          });
        }
      }

      const remaining = Number(expData.remaining || 0);
      if (remaining <= 0 || flows.length === 0) break;
      offset += flows.length;
    }
  }

  return collected;
}

export async function fetchCmvData(
  startDate: string,
  endDate: string,
  unitParam: string = "all",
  dateType: "due_date" | "competence_date" = "due_date"
): Promise<CmvApiResponse> {
  let targetStores: Array<{ id: string; name: string; slugKey?: string }> = [];

  const normUnit = unitParam.toLowerCase();
  if (normUnit === "all") {
    targetStores = Object.entries(TAKEAT_STORES).map(([slug, s]) => ({ ...s, slugKey: slug }));
  } else if (TAKEAT_STORES[normUnit]) {
    targetStores = [{ ...TAKEAT_STORES[normUnit], slugKey: normUnit }];
  } else {
    const storeById = Object.entries(TAKEAT_STORES).find(([, s]) => s.id === unitParam);
    if (storeById) {
      targetStores = [{ ...storeById[1], slugKey: storeById[0] }];
    } else {
      targetStores = [{ id: unitParam, name: `Loja ${unitParam}` }];
    }
  }

  let publicTokenPromise: Promise<string> | null = null;
  const ensurePublicToken = () => {
    if (!publicTokenPromise) publicTokenPromise = getTakeatAccessToken();
    return publicTokenPromise;
  };

  let globalFaturamento = 0;
  const storeResults: StoreResult[] = [];
  const globalCostCenters = createEmptyCostCenters();
  let globalAllExpensesTotal = 0;
  const globalChannels: ChannelBreakdown = {
    table: 0,
    delivery: 0,
    ifood: 0,
    balcony: 0,
  };

  const slices = splitDateInterval(startDate, endDate, 80);

  for (const store of targetStores) {
    let storeRevenue = 0;
    let storeChannels: ChannelBreakdown | undefined = undefined;
    const storeCostCenters = createEmptyCostCenters();

    // 1. Faturamento oficial 100% fiel do painel Gestor Takeat (general-cards em horário da Bahia)
    if (store.slugKey) {
      const official = await fetchTakeatStoreOfficialRevenue(store.slugKey, startDate, endDate);
      if (official && official.total >= 0) {
        storeRevenue = official.total;
        storeChannels = official.channels;
        globalChannels.table = round2(globalChannels.table + official.channels.table);
        globalChannels.delivery = round2(globalChannels.delivery + official.channels.delivery);
        globalChannels.ifood = round2(globalChannels.ifood + official.channels.ifood);
        globalChannels.balcony = round2(globalChannels.balcony + official.channels.balcony);
      }
    }

    // Fallback de receita via cash-flows públicos apenas se a loja não tiver credenciais PDV (ex.: Tios)
    if (storeRevenue === 0 && store.id !== "121908") {
      try {
        const pubToken = await ensurePublicToken();
        for (const slice of slices) {
          const revenueParams = new URLSearchParams({
            restaurant_id: store.id,
            start_date: slice.start,
            end_date: slice.end,
            is_earning: "true",
            date_type: dateType,
          });
          const revRes = await fetch(
            `https://public-api.takeat.app/v1/financial/cash-flows?${revenueParams.toString()}`,
            { headers: { Authorization: `Bearer ${pubToken}` } }
          );
          if (revRes.ok) {
            const revData = await revRes.json();
            storeRevenue = round2(storeRevenue + parseFloat(revData.totals?.total_earnings || "0"));
          }
        }
      } catch (e) {
        console.warn(`Aviso ao consultar receita loja ${store.name}:`, e);
      }
    }

    // 2. Despesas oficiais: prioriza o backend oficial do Gestor Takeat (Bahia UTC-3, 100% fiel ao painel)
    // e usa a API pública Multilojas como fallback para unidades sem login PDV (Central / Tios).
    let storeItems: CostCenterItem[] | null = null;
    if (store.slugKey && getDefaultTakeatCredentials(store.slugKey)) {
      storeItems = await fetchTakeatPdvStoreExpenses(
        { id: store.id, name: store.name, slugKey: store.slugKey },
        slices,
        dateType
      );
    }

    if (!storeItems) {
      const pubToken = await ensurePublicToken();
      storeItems = await fetchTakeatPublicApiStoreExpenses(pubToken, store, slices, dateType);
    }

    for (const formattedItem of storeItems) {
      const matchedKey = formattedItem.costCenterKey;

      storeCostCenters[matchedKey].total = round2(storeCostCenters[matchedKey].total + formattedItem.value);
      storeCostCenters[matchedKey].items.push(formattedItem);

      globalCostCenters[matchedKey].total = round2(globalCostCenters[matchedKey].total + formattedItem.value);
      globalCostCenters[matchedKey].items.push(formattedItem);

      globalAllExpensesTotal = round2(globalAllExpensesTotal + formattedItem.value);
    }

    // Fallback: se storeRevenue for 0 e houver faturamento local registrado no store.ts, utiliza
    if (storeRevenue === 0 && typeof window !== "undefined") {
      try {
        const localRevenues = managementStore.getRevenues();
        const matched = localRevenues.filter((r) => {
          const matchUnit = r.unitId === store.id || (store.slugKey && r.unitId === store.slugKey);
          return matchUnit && r.date >= startDate && r.date <= endDate;
        });
        const localSum = matched.reduce((acc, cur) => acc + (cur.netRevenue || cur.grossRevenue || 0), 0);
        if (localSum > 0) {
          storeRevenue = round2(localSum);
        }
      } catch {}
    }

    globalFaturamento = round2(globalFaturamento + storeRevenue);

    // Total padrão do CMV (Bebida + Embalagem + M. Prima + C. Produção)
    const storeTotalInsumos = round2(
      storeCostCenters.bebida.total +
        storeCostCenters.embalagem.total +
        storeCostCenters.mPrima.total +
        storeCostCenters.cProducao.total
    );

    const storeCmvPercent =
      storeRevenue > 0 ? (storeTotalInsumos / storeRevenue) * 100 : 0;

    // Atualiza percentuais e subcategorias por centro de custo para a loja
    (Object.keys(storeCostCenters) as CostCenterKey[]).forEach((key) => {
      storeCostCenters[key].percent =
        storeRevenue > 0 ? (storeCostCenters[key].total / storeRevenue) * 100 : 0;
      storeCostCenters[key].subcategories = computeSubcategories(storeCostCenters[key].items);
    });

    storeResults.push({
      storeId: store.id,
      storeName: store.name,
      faturamento: storeRevenue,
      totalInsumos: storeTotalInsumos,
      cmvPercent: Math.round(storeCmvPercent * 100) / 100,
      costCenters: storeCostCenters,
      items: storeItems,
      channels: storeChannels,
    });
  }

  const globalTotalInsumos = round2(
    globalCostCenters.bebida.total +
      globalCostCenters.embalagem.total +
      globalCostCenters.mPrima.total +
      globalCostCenters.cProducao.total
  );

  const globalCmvPercent =
    globalFaturamento > 0 ? (globalTotalInsumos / globalFaturamento) * 100 : 0;

  // Atualiza percentuais e subcategorias por centro de custo global
  (Object.keys(globalCostCenters) as CostCenterKey[]).forEach((key) => {
    globalCostCenters[key].percent =
      globalFaturamento > 0 ? (globalCostCenters[key].total / globalFaturamento) * 100 : 0;
    globalCostCenters[key].subcategories = computeSubcategories(globalCostCenters[key].items);
  });

  return {
    success: true,
    period: { startDate, endDate },
    dateType,
    unitId: unitParam,
    isConsolidated: targetStores.length > 1,
    summary: {
      faturamento: globalFaturamento,
      totalInsumos: globalTotalInsumos,
      allExpensesTotal: globalAllExpensesTotal,
      cmvPercent: Math.round(globalCmvPercent * 100) / 100,
      costCenters: globalCostCenters,
      channels: globalChannels,
    },
    stores: storeResults,
  };
}
