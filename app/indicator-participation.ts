const normalize = (value: string | null | undefined) => String(value || "")
  .normalize("NFD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLocaleLowerCase("pt-BR")
  .replace(/^er\s+/, "")
  .trim();

const commonExclusions = {
  codes: new Set(["22554", "21470", "22588", "23318"]),
  names: new Set(["alem paraiba", "benfica", "leopoldina", "santos dumont"]),
};

const exclusions: Record<string, { codes: Set<string>; names: Set<string> }> = {
  "pec-omni": commonExclusions,
  medallia: commonExclusions,
  "plataforma-logistica": commonExclusions,
  "quebra-estoque": commonExclusions,
  arruamento: { codes: new Set(["24064", "21470"]), names: new Set(["aimores", "benfica"]) },
};

export function indicatorParticipation(indicatorId: string, storeName: string, storeCode?: string | null) {
  const excluded = exclusions[indicatorId];
  if (!excluded) return true;
  const code = String(storeCode || "").replace(/\D/g, "");
  const name = normalize(storeName);
  return !excluded.codes.has(code) && !excluded.names.has(name);
}
