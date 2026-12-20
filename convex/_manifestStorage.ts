// Distinguish manifest uploads from page content/legacy storage. Unlinked
// files with this MIME type can be reclaimed after the maximum action lifetime.
export const MANIFEST_CONTENT_TYPE = "application/vnd.betterman.release-manifest+json";
export const MANIFEST_ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const LICENSE_CONTENT_TYPE = "application/vnd.betterman.license+json";

export const INLINE_MANIFEST_BYTES = 64 * 1024;

export function usesStandardLicenses(distro: unknown) {
  return distro === "fedora" || distro === "arch" || distro === "alpine";
}

// The same coverage rule applies when ingesting a new release and when
// reading a legacy manifest. Warning-only notices remain selectable.
export function warningPackages(manifest: unknown): string[] {
  const names: string[] = [];
  if (manifest && typeof manifest === "object" && "packages" in manifest && Array.isArray(manifest.packages)) {
    for (const entry of manifest.packages) {
      if (typeof entry?.name === "string" && Array.isArray(entry.standardLicenseIdentifiers) && !entry.standardLicenseIdentifiers.length) {
        names.push(entry.name.toLowerCase());
      }
    }
  }
  return names;
}

// Keep the whole index or omit it. A truncated index would hide warnings.
export function boundedWarnings(names: unknown): string[] | undefined {
  if (!Array.isArray(names) || names.length > 4096 || !names.every(name => typeof name === "string")) return;
  if (new TextEncoder().encode(JSON.stringify(names)).length > 64 * 1024) return;
  return names;
}
