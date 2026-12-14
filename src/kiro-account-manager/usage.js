// Adapted from getUsageAndLimits (REST branch) and normalizeResetDate in
// chaogei/Kiro-account-manager, AGPL-3.0. See upstream/manifest.json.
export function normalizeResetDate(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    const date = new Date(value * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

export function normalizeUsage(result) {
  return {
    ...result,
    usageBreakdownList: result?.usageBreakdownList?.map(b => {
      const trial = b.freeTrialInfo ?? b.freeTrialUsage;
      return {
        ...b,
        resourceType: b.resourceType || b.type,
        freeTrialInfo: trial ? { ...trial, freeTrialExpiry: normalizeResetDate(trial.freeTrialExpiry) } : undefined,
        bonuses: b.bonuses?.map(bonus => ({ ...bonus, expiresAt: normalizeResetDate(bonus.expiresAt) }))
      };
    }),
    nextDateReset: normalizeResetDate(result?.nextDateReset)
  };
}
