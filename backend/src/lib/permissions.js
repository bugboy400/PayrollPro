/** Resolve role defaults and explicit per-user overrides into effective access. */
export function resolvePermissionCodes({
  defaultCodes = [],
  overrides = [],
  adminOnlyCodes = [],
  isAdmin = false,
  allCodes = [],
}) {
  if (isAdmin) return [...new Set(allCodes)];

  const effective = new Set(defaultCodes);
  for (const override of overrides) {
    if (!override?.code || typeof override.granted !== 'boolean') continue;
    if (override.granted) effective.add(override.code);
    else effective.delete(override.code);
  }
  for (const code of adminOnlyCodes) effective.delete(code);
  return [...effective];
}
