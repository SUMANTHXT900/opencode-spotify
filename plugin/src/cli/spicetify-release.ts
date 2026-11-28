// Dynamic Spicetify release discovery (B26 / I2).
//
// The installer script itself is pinned, but the release *target* must not be.
// This module resolves the latest published stable release from GitHub and
// validates it strictly, so the mutation path never contains a static version:
//   * only stable semver tags are accepted (no prerelease/build/leading zeros),
//   * drafts and prereleases are rejected defensively,
//   * the target must satisfy the shared MIN_SPICETIFY floor,
//   * the exact Windows asset for the host architecture must exist,
//   * every asset URL must be the upstream GitHub release URL.
//
// Failure is always explicit and never substituted with a hardcoded version.
import { MIN_SPICETIFY, SPICETIFY_REPO, compareVersions } from "./compat.ts"

export interface ReleaseAsset {
  name: string
  size: number
  /** "sha256:<64 hex>" when GitHub publishes one; metadata only. */
  digest: string | null
  url: string
}

export interface SpicetifyRelease {
  /** Canonical "9.9.9" (no leading v). */
  version: string
  /** Raw tag, e.g. "v9.9.9". */
  tag: string
  releaseId: number | null
  publishedAt: string | null
  assets: ReleaseAsset[]
  source: "github"
  fetchedAt: number
}

export type ReleaseErrorCode =
  | "E_OFFLINE"
  | "E_RELEASE_LOOKUP"
  | "E_RATE_LIMIT"
  | "E_RELEASE_INVALID"
  | "E_RELEASE_PRERELEASE"
  | "E_RELEASE_ASSET"
  | "E_RELEASE_UNSUPPORTED"

export type ReleaseResolution =
  | { ok: true; release: SpicetifyRelease }
  | { ok: false; code: ReleaseErrorCode; error: string; retryAfter?: number }

export interface ResolveReleaseInput {
  offline?: boolean
  fetcher?: typeof fetch
  arch?: string | null
  requireWindowsAsset?: boolean
  /** Absolute epoch ms, or a clock function (kept for callers/tests). */
  now?: number | (() => number)
  /** Optional cooperative cancellation; combined with the 12s timeout. */
  signal?: AbortSignal
}

export const SPICETIFY_RELEASES_URL = `https://api.github.com/repos/${SPICETIFY_REPO}/releases/latest`

/** Quota-free latest-release page: a redirect to `.../releases/tag/vX.Y.Z`, no api.github.com call. */
export const SPICETIFY_LATEST_PAGE_URL = `https://github.com/${SPICETIFY_REPO}/releases/latest`

const RELEASE_TIMEOUT_MS = 12_000
const REDIRECT_TIMEOUT_MS = 12_000
const MAX_METADATA_BYTES = 512 * 1024
const GITHUB_ASSET_PREFIX = `https://github.com/${SPICETIFY_REPO}/releases/download/`
const STABLE_VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/**
 * Strict stable version parser. Accepts an optional leading `v`; rejects
 * prerelease identifiers, build metadata, incomplete versions, leading zeros
 * and any surrounding text. Returns the canonical version without `v`.
 */
export function parseStableVersion(value: unknown): string | null {
  if (typeof value !== "string") return null
  const match = STABLE_VERSION.exec(value.trim())
  if (!match) return null
  return `${match[1]}.${match[2]}.${match[3]}`
}

/** Map a host architecture string to the release asset token. */
export function releaseArchToken(value: string | null | undefined): "x64" | "arm64" | "x32" | null {
  if (typeof value !== "string") return null
  const token = value.trim().toLowerCase()
  if (token === "x64" || token === "amd64" || token === "x86_64") return "x64"
  if (token === "arm64" || token === "aarch64") return "arm64"
  if (token === "x32" || token === "ia32" || token === "x86" || token === "386") return "x32"
  return null
}

export function windowsAssetName(version: string, arch: "x64" | "arm64" | "x32"): string {
  return `spicetify-${version}-windows-${arch}.zip`
}

/** The reviewed asset for a release/architecture, or null when absent. */
export function spicetifyReleaseAsset(
  release: SpicetifyRelease,
  arch: string | null | undefined,
): ReleaseAsset | null {
  const token = releaseArchToken(arch)
  if (!token) return null
  const name = windowsAssetName(release.version, token)
  return release.assets.find((asset) => asset.name === name) ?? null
}

function resolveNow(now: ResolveReleaseInput["now"]): number {
  if (typeof now === "function") {
    try {
      const value = now()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      return Date.now()
    }
  }
  return typeof now === "number" && Number.isFinite(now) ? now : Date.now()
}

function rateLimitDetails(response: Response, nowMs: number): { limited: boolean; retryAfter?: number } {
  const remaining = response.headers.get("x-ratelimit-remaining")
  const limited = response.status === 429 || remaining === "0"
  if (!limited) return { limited: false }
  const retryAfterHeader = response.headers.get("retry-after")
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader)
    if (Number.isFinite(seconds) && seconds >= 0) return { limited: true, retryAfter: Math.ceil(seconds) }
    const at = Date.parse(retryAfterHeader)
    if (Number.isFinite(at)) return { limited: true, retryAfter: Math.max(0, Math.ceil((at - nowMs) / 1000)) }
  }
  const reset = Number(response.headers.get("x-ratelimit-reset"))
  if (Number.isFinite(reset) && reset > 0) {
    return { limited: true, retryAfter: Math.max(0, Math.ceil(reset - nowMs / 1000)) }
  }
  return { limited: true }
}

function invalid(error: string): ReleaseResolution {
  return { ok: false, code: "E_RELEASE_INVALID", error }
}

/**
 * Per-process reuse of redirect-resolved tags, keyed by repo. One CLI run
 * resolves `.../releases/latest` at most once per repo: the version check in
 * main, the installer target resolution, and the post-install verification
 * all share the first successful redirect instead of fetching it twice.
 * CLI runs are short-lived single processes, so no TTL is needed.
 */
const redirectTagCache = new Map<string, { version: string; tag: string }>()

/** Test seam: reset redirect reuse between redirect-path tests. */
export function clearSpicetifyRedirectCacheForTests(): void {
  redirectTagCache.clear()
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/**
 * Strictly validate a `.../releases/latest` redirect target. Only an exact
 * `https://github.com/<repo>/releases/tag/<tag>` location yields a version;
 * any other host, path shape, or query/hash is rejected fail-closed (the
 * caller falls back to the API lookup). With `strict` (default) the tag must
 * be stable semver; with `strict: false` any non-empty, whitespace-free
 * single-segment tag is accepted and the leading `v` is stripped for the
 * version (Marketplace tags are not guaranteed semver).
 */
export function parseRepoTagRedirect(
  location: string | null | undefined,
  repo: string,
  strict = true,
): { version: string; tag: string } | null {
  if (!location) return null
  let url: URL
  try {
    url = new URL(location)
  } catch {
    return null
  }
  if (url.protocol !== "https:") return null
  if (url.hostname.toLowerCase() !== "github.com") return null
  if (url.search || url.hash) return null
  const expectedPrefix = `/${repo}/releases/tag/`
  if (!url.pathname.startsWith(expectedPrefix)) return null
  let rest = url.pathname.slice(expectedPrefix.length)
  if (rest.endsWith("/")) rest = rest.slice(0, -1)
  if (!rest || rest.includes("/")) return null
  if (strict) {
    const version = parseStableVersion(rest)
    if (!version) return null
    return { version, tag: rest.trim() }
  }
  const tag = rest.trim()
  const version = tag.replace(/^v/i, "").trim()
  if (!version || /\s/.test(version)) return null
  return { version, tag }
}

export interface RedirectTagInput {
  fetcher?: typeof fetch
  /** Timeout/cancel signal for the redirect probe. */
  signal?: AbortSignal
  repo?: string
  pageUrl?: string
  timeoutMs?: number
  /** False for repos whose tags are not guaranteed stable semver. */
  strict?: boolean
}

/**
 * Resolve the latest tag via the quota-free `.../releases/latest` redirect
 * (HEAD first, GET fallback when HEAD is rejected with 405/501). Returns null
 * on any failure so callers fall back to the `api.github.com` lookup. Never
 * throws and never consumes `api.github.com` quota.
 */
export async function resolveRepoLatestTagViaRedirect(
  input: RedirectTagInput = {},
): Promise<{ version: string; tag: string } | null> {
  const repo = input.repo ?? SPICETIFY_REPO
  const strict = input.strict ?? true
  const cached = redirectTagCache.get(repo)
  if (cached) return cached
  const pageUrl = input.pageUrl ?? `https://github.com/${repo}/releases/latest`
  const fetcher = input.fetcher ?? fetch
  const headers = {
    "User-Agent": "opencode-spotify-installer",
    "Cache-Control": "no-cache",
  }
  const request = async (method: "HEAD" | "GET"): Promise<Response | "retry-get" | null> => {
    let response: Response
    try {
      const signals: AbortSignal[] = [AbortSignal.timeout(input.timeoutMs ?? REDIRECT_TIMEOUT_MS)]
      if (input.signal) signals.push(input.signal)
      response = await fetcher(pageUrl, {
        method,
        headers,
        redirect: "manual",
        signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
      })
    } catch {
      return null
    }
    if (response.status === 405 || response.status === 501) return "retry-get"
    if (!isRedirectStatus(response.status)) return null
    return response
  }

  let first: Response | "retry-get" | null
  try {
    first = await request("HEAD")
  } catch {
    return null
  }
  let response: Response | null = null
  if (first === "retry-get" || first === null) {
    // HEAD reached no redirect endpoint verdict: retry once with GET only
    // when the method itself was rejected; any other HEAD outcome (a
    // non-redirect status or a transport failure) falls back to the API.
    if (first !== "retry-get") return null
    try {
      const second = await request("GET")
      if (second === "retry-get" || second === null) return null
      response = second
    } catch {
      return null
    }
  } else {
    response = first
  }
  const parsed = parseRepoTagRedirect(response.headers.get("location"), repo, strict)
  if (!parsed) return null
  redirectTagCache.set(repo, parsed)
  return parsed
}

function parseAsset(value: unknown): ReleaseAsset | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  if (typeof record.name !== "string" || !record.name.trim()) return null
  // GitHub's asset API puts the API URL in `url`; the install URL is
  // `browser_download_url`. Only the latter may be used for downloads.
  const browser = typeof record.browser_download_url === "string" ? record.browser_download_url : null
  const legacy = typeof record.url === "string" && record.url.startsWith(GITHUB_ASSET_PREFIX) ? record.url : null
  const download = browser ?? legacy
  if (download === null || !download.startsWith(GITHUB_ASSET_PREFIX)) return null
  const size = typeof record.size === "number" && Number.isFinite(record.size) && record.size >= 0
    ? record.size
    : 0
  const digest = typeof record.digest === "string" && /^sha256:[0-9a-f]{64}$/i.test(record.digest)
    ? record.digest.toLowerCase()
    : null
  return { name: record.name, size, digest, url: download }
}

/**
 * Resolve the latest stable Spicetify release. Never falls back to a known
 * version: any failure is reported with its own code and no target.
 */
export async function resolveSpicetifyRelease(input: ResolveReleaseInput = {}): Promise<ReleaseResolution> {
  if (input.offline) {
    return {
      ok: false,
      code: "E_OFFLINE",
      error: "Offline mode: the latest stable Spicetify release was not looked up; no install or upgrade target exists.",
    }
  }

  const nowMs = resolveNow(input.now)
  const fetcher = input.fetcher ?? fetch

  // Primary path: the quota-free `.../releases/latest` redirect. Zero
  // `api.github.com` calls, so unauthenticated 60/hr rate limits are never
  // touched when the redirect answers. Any failure falls through to the API.
  const redirect = await resolveRepoLatestTagViaRedirect({
    fetcher,
    repo: SPICETIFY_REPO,
    ...(input.signal ? { signal: input.signal } : {}),
  })
  if (redirect) {
    if (compareVersions(redirect.version, MIN_SPICETIFY) === -1) {
      return {
        ok: false,
        code: "E_RELEASE_UNSUPPORTED",
        error: `Spicetify ${redirect.version} is older than the supported minimum ${MIN_SPICETIFY}.`,
      }
    }
    const archs: Array<"x64" | "arm64" | "x32"> = ["x64", "arm64", "x32"]
    const release: SpicetifyRelease = {
      version: redirect.version,
      tag: redirect.tag,
      releaseId: null,
      publishedAt: null,
      // Deterministic upstream asset URLs (the official installer downloads
      // the matching file itself and fails closed on 404). No per-asset API
      // metadata is needed to name the target.
      assets: archs.map((arch) => {
        const name = windowsAssetName(redirect.version, arch)
        return {
          name,
          size: 0,
          digest: null,
          url: `${GITHUB_ASSET_PREFIX}v${redirect.version}/${name}`,
        }
      }),
      source: "github",
      fetchedAt: nowMs,
    }
    if (input.requireWindowsAsset) {
      const arch = releaseArchToken(input.arch)
      if (!arch) {
        return {
          ok: false,
          code: "E_RELEASE_UNSUPPORTED",
          error: `The host architecture ${JSON.stringify(input.arch ?? null)} has no reviewed Windows release asset. Automatic installation is refused.`,
        }
      }
      const asset = spicetifyReleaseAsset(release, arch)
      if (!asset || !asset.url.startsWith(GITHUB_ASSET_PREFIX)) {
        return {
          ok: false,
          code: "E_RELEASE_ASSET",
          error: `release v${redirect.version} has no ${windowsAssetName(redirect.version, arch)} asset. The install is refused before approval.`,
        }
      }
    }
    return { ok: true, release }
  }

  const signals: AbortSignal[] = [AbortSignal.timeout(RELEASE_TIMEOUT_MS)]
  if (input.signal) signals.push(input.signal)

  let response: Response
  try {
    response = await fetcher(SPICETIFY_RELEASES_URL, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "opencode-spotify-installer",
        "Cache-Control": "no-cache",
      },
      redirect: "error",
      signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
    })
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "release lookup failed"
    return {
      ok: false,
      code: "E_RELEASE_LOOKUP",
      error: `GitHub release metadata could not be retrieved: ${detail.slice(0, 200)}`,
    }
  }

  if (!response.ok) {
    const limit = rateLimitDetails(response, nowMs)
    if (limit.limited) {
      return {
        ok: false,
        code: "E_RATE_LIMIT",
        error: `GitHub rate limit reached (HTTP ${response.status})${limit.retryAfter !== undefined ? `; retry after ${limit.retryAfter}s` : ""}. No release target is available.`,
        ...(limit.retryAfter !== undefined ? { retryAfter: limit.retryAfter } : {}),
      }
    }
    if (response.status === 404) {
      return {
        ok: false,
        code: "E_RELEASE_LOOKUP",
        error: "GitHub reports no published stable release (HTTP 404). No release target is available.",
      }
    }
    return {
      ok: false,
      code: "E_RELEASE_LOOKUP",
      error: `GitHub release metadata unavailable (HTTP ${response.status}). No release target is available.`,
    }
  }

  const declared = Number(response.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > MAX_METADATA_BYTES) {
    return invalid("release metadata is larger than the accepted 512 KiB cap")
  }

  let text: string
  try {
    text = await response.text()
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : "body read failed"
    return { ok: false, code: "E_RELEASE_LOOKUP", error: `GitHub release metadata could not be read: ${detail.slice(0, 200)}` }
  }
  if (Buffer.byteLength(text, "utf8") > MAX_METADATA_BYTES) {
    return invalid("release metadata is larger than the accepted 512 KiB cap")
  }

  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    return invalid("GitHub release metadata is not valid JSON")
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return invalid("GitHub release metadata is not a JSON object")
  }
  const record = payload as Record<string, unknown>

  if (record.draft === true) {
    return invalid("GitHub returned a draft release; drafts are never install targets")
  }
  if (record.prerelease === true) {
    return {
      ok: false,
      code: "E_RELEASE_PRERELEASE",
      error: "GitHub returned a prerelease; only published stable releases are install targets.",
    }
  }

  const version = parseStableVersion(record.tag_name)
  if (!version) {
    return invalid(`release tag ${JSON.stringify(record.tag_name ?? null)} is not a strict stable semver version`)
  }
  if (compareVersions(version, MIN_SPICETIFY) === -1) {
    return {
      ok: false,
      code: "E_RELEASE_UNSUPPORTED",
      error: `Spicetify ${version} is older than the supported minimum ${MIN_SPICETIFY}.`,
    }
  }

  if (!Array.isArray(record.assets)) {
    return invalid("release metadata has no assets array")
  }
  const assets: ReleaseAsset[] = []
  for (const entry of record.assets) {
    const asset = parseAsset(entry)
    if (!asset) {
      // Fail closed: an asset outside the upstream GitHub release URL space is
      // never acceptable, even if the expected file name happens to exist.
      return {
        ok: false,
        code: "E_RELEASE_ASSET",
        error: "release metadata contains an asset with an invalid or non-GitHub URL",
      }
    }
    assets.push(asset)
  }

  const release: SpicetifyRelease = {
    version,
    tag: typeof record.tag_name === "string" ? record.tag_name.trim() : `v${version}`,
    releaseId: typeof record.id === "number" && Number.isFinite(record.id) ? record.id : null,
    publishedAt: typeof record.published_at === "string" ? record.published_at : null,
    assets,
    source: "github",
    fetchedAt: nowMs,
  }

  if (input.requireWindowsAsset) {
    const arch = releaseArchToken(input.arch)
    if (!arch) {
      return {
        ok: false,
        code: "E_RELEASE_UNSUPPORTED",
        error: `The host architecture ${JSON.stringify(input.arch ?? null)} has no reviewed Windows release asset. Automatic installation is refused.`,
      }
    }
    const asset = spicetifyReleaseAsset(release, arch)
    if (!asset) {
      return {
        ok: false,
        code: "E_RELEASE_ASSET",
        error: `release v${version} has no ${windowsAssetName(version, arch)} asset. The install is refused before approval.`,
      }
    }
    if (!asset.url.startsWith(GITHUB_ASSET_PREFIX)) {
      return {
        ok: false,
        code: "E_RELEASE_ASSET",
        error: `the ${asset.name} asset URL is not an upstream GitHub release URL.`,
      }
    }
  }

  return { ok: true, release }
}
