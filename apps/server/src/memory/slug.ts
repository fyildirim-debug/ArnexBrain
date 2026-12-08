/** Folds Turkish characters to ASCII and lowercases (key and alias normalisation) */
const TR_MAP: Record<string, string> = { ç: 'c', ğ: 'g', ı: 'i', ö: 'o', ş: 's', ü: 'u', â: 'a', î: 'i', û: 'u' };
export const deaccent = (s: string) => s.toLowerCase().replace(/[çğıöşüâîû]/g, (ch) => TR_MAP[ch] ?? ch);

/** Entry key: kebab-case, at most 96 characters */
export function memoryKeySlug(input: string): string {
  return deaccent(input)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
}
