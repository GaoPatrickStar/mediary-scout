import {
  decodeEmbyMediaSourceId, encodeEmbyMediaSourceId, extractEmbyToken,
  extractVirtualEmbyPlaybackBinding, handleVirtualEmbyRequest, isDirectRedirectProvider,
  loadAccountCatalog, loadPlayableCopiesForItem, parseEmbyItemId, verifyVirtualEmbyPlaybackToken,
  VIRTUAL_EMBY_SETTING_KEYS, type VirtualEmbyContext, type VirtualEmbyRequest,
  type VirtualEmbyResult, type WorkflowRepository,
} from "@media-track/workflow";
import {
  assertFamilyGrantsCurrent, familyMembership, getFamilyAccount, getViewerFamilyGrants,
  isFamilySchemaReady, withFamilyProgressTransaction,
} from "./family-share-service";
import { assertFamilyCopyInTransaction, createFamilyLibraryRepository, FamilyEmbyError, familyProgressRepository } from "./family-share-library";
import { FamilyStreamGate } from "./family-share-streams";
import type { FamilyGrant } from "./family-share-types";
import { currentEmbyMasterFingerprint, fingerprintEmbyMasterToken } from "./family-share-token";

export class FamilyEmbyAccess {
  private selected: FamilyGrant | null = null;
  constructor(readonly viewerId: string, readonly grants: readonly FamilyGrant[], readonly isMember: boolean,
    readonly masterTokenFingerprint: string) {}
  selectStorage(storageId: string): FamilyGrant {
    const grant = this.grants.find((g) => g.storageId === storageId && g.grantState === "active");
    if (!grant) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
    this.selected = grant;
    return grant;
  }
  async check(grant?: FamilyGrant): Promise<void> {
    const account = await getFamilyAccount(this.viewerId);
    if (!account || account.isDisabled) throw new FamilyEmbyError(401, "ACCOUNT_DISABLED");
    if (this.isMember) await assertFamilyGrantsCurrent(this.viewerId, grant ? [grant] : this.selected ? [this.selected] : this.grants);
    if (await currentEmbyMasterFingerprint(this.viewerId) !== this.masterTokenFingerprint) {
      throw new FamilyEmbyError(401, "UNAUTHENTICATED");
    }
  }
  async gateSelected(parent?: AbortSignal): Promise<FamilyStreamGate> {
    if (!this.selected) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
    return this.gate(this.selected.storageId, parent);
  }
  async gate(storageId: string, parent?: AbortSignal): Promise<FamilyStreamGate> {
    const grant = this.selectStorage(storageId);
    const gate = new FamilyStreamGate(this.viewerId, grant, this.masterTokenFingerprint, parent);
    try { await this.check(grant); gate.assertOpen(); return gate; }
    catch (error) { gate.close(error); throw error; }
  }
}

function normalizedSegments(path: string[]): string[] {
  let start = 0;
  while (["emby", "jellyfin", "mediabrowser"].includes(path[start]?.toLowerCase() ?? "")) start++;
  return path.slice(start).filter(Boolean);
}
function sourceIds(req: VirtualEmbyRequest, segments: string[]): string[] {
  const ids = [...req.query.entries()].filter(([k]) => k.toLowerCase() === "mediasourceid").map(([, v]) => v);
  const body = req.body;
  if (body && typeof body === "object" && !Array.isArray(body)) for (const [k, v] of Object.entries(body)) if (k.toLowerCase() === "mediasourceid") ids.push(String(v));
  if (segments[0]?.toLowerCase() === "videos" && segments[3]?.toLowerCase() === "subtitles" && segments[2]) ids.push(segments[2]);
  return ids;
}

async function validateResources(req: VirtualEmbyRequest, repo: WorkflowRepository, viewerId: string, allowProxyStreams: boolean): Promise<void> {
  const segments = normalizedSegments(req.pathSegments), lower = segments.map((s) => s.toLowerCase());
  const ids: string[] = [];
  const reserved: Record<string, readonly string[]> = { items: ["counts", "filters", "filters2"], shows: ["nextup", "upcoming"], movies: ["recommendations"], videos: [] };
  if (lower[0] && lower[0] in reserved && segments[1] && !reserved[lower[0]]!.includes(lower[1] ?? "")) ids.push(segments[1]);
  if (lower[0] === "users" && ["items", "playingitems", "playeditems"].includes(lower[2] ?? "") && segments[3] && !["latest", "resume"].includes(lower[3] ?? "")) ids.push(segments[3]);
  for (const [key, value] of req.query) if (["parentid", "ids", "seriesid", "seasonid", "itemid"].includes(key.toLowerCase()) && value) ids.push(...value.split(","));
  if (!ids.length) return;
  const catalog = await loadAccountCatalog(repo, viewerId, { allowProxyStreams });
  for (const id of ids) {
    const ref = parseEmbyItemId(id);
    const present = ref?.kind === "library" || catalog.movieById.has(id) || catalog.seriesById.has(id) || catalog.seasonById.has(id) || catalog.episodeById.has(id) ||
      (ref?.kind === "person" && [...catalog.movies, ...catalog.tvSeries, ...catalog.animeSeries].some((item) => item.enrichment?.people.some((person) => person.id === ref.personId)));
    if (!present) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
  }
}

/** Called by the existing Emby alias route, before any web-cookie login gate. */
export async function handleFamilyVirtualEmbyRequest(req: VirtualEmbyRequest, ctx: VirtualEmbyContext): Promise<{ result: VirtualEmbyResult; access: FamilyEmbyAccess | null }> {
  let access: FamilyEmbyAccess | null = null;
  try {
    if (process.env.MEDIA_TRACK_MULTI_USER !== "1" || !(await isFamilySchemaReady())) return { result: await handleVirtualEmbyRequest(req, ctx), access };
    const isAccountEnabled = async (id: string) => { const account = await getFamilyAccount(id); return Boolean(account && !account.isDisabled); };
    // Preserve the existing public TMDB poster path for old clients without
    // image auth headers. Public artwork is never evidence of media permission.
    const modeContext: VirtualEmbyContext = { ...ctx, protectImages: false, isAccountEnabled };
    const segments = normalizedSegments(req.pathSegments), lower = segments.map((s) => s.toLowerCase());
    const token = extractEmbyToken(req.headers, req.query);
    // Public probes and AuthenticateByName are still handled by the existing protocol.
    if (!token || (lower[0] === "users" && lower[1] === "authenticatebyname")) return { result: await handleVirtualEmbyRequest(req, modeContext), access };
    const isShort = token.startsWith("pt_");
    const streamRoute = ["GET", "HEAD"].includes(req.method.toUpperCase()) && ((lower[0] === "videos" && (lower[2] === "stream" || lower[2]?.startsWith("stream.") || lower[2] === "original" || lower[2]?.startsWith("original.") || lower[3] === "subtitles")) || (lower[0] === "items" && lower[2] === "download"));
    let masterTokenFingerprint = isShort ? null : fingerprintEmbyMasterToken(token);
    const account = isShort
      ? streamRoute && segments[1] ? await verifyVirtualEmbyPlaybackToken({ repo: ctx.repository, token, itemId: segments[1], isAccountEnabled,
        onMasterTokenVerified: (_id, masterToken) => { masterTokenFingerprint = fingerprintEmbyMasterToken(masterToken); } }) : null
      : ctx.repository.findAccountBySetting ? await ctx.repository.findAccountBySetting(VIRTUAL_EMBY_SETTING_KEYS.token, token) : null;
    if (!account || !masterTokenFingerprint) return { result: { kind: "json", status: 401, body: { error: "Invalid Emby access token" } }, access };
    if (!await isAccountEnabled(account.id)) throw new FamilyEmbyError(401, "ACCOUNT_DISABLED");
    const membership = await familyMembership(account.id);
    if (!membership) {
      // Independent accounts keep their own resources and are never registered as shared streams.
      access = new FamilyEmbyAccess(account.id, [], false, masterTokenFingerprint);
      const result = await handleVirtualEmbyRequest(req, modeContext);
      await access.check();
      return { result, access };
    }
    const grants = (await getViewerFamilyGrants(account.id)).filter((g) => g.grantState === "active" && g.memberId === account.id && g.ownerId === membership.ownerId);
    access = new FamilyEmbyAccess(account.id, grants, true, masterTokenFingerprint);
    const scoped = createFamilyLibraryRepository(ctx.repository, account.id, membership.ownerId, grants);
    const query = new URLSearchParams(req.query);
    const requestedSources = sourceIds(req, segments);
    if (new Set(requestedSources).size > 1) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
    const bodyRecord = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
    const sourceItemId = lower[0] === "users" ? segments[3] : lower[0] === "sessions" && lower[1] === "playing" ? String(bodyRecord["ItemId"] ?? bodyRecord["itemId"] ?? "") : segments[1];
    for (const source of requestedSources) {
      const decoded = decodeEmbyMediaSourceId(source);
      if (!decoded || !grants.some((g) => g.storageId === decoded.storageId) || !sourceItemId) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
      const copies = await loadPlayableCopiesForItem(scoped, account.id, sourceItemId);
      if (!copies.some((copy) => copy.storage.id === decoded.storageId && copy.fileId === decoded.fileId)) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
      if (streamRoute) access.selectStorage(decoded.storageId);
      query.set("MediaSourceId", source);
    }
    const binding = isShort ? extractVirtualEmbyPlaybackBinding(token) : null;
    if (isShort) {
      if (!binding) throw new FamilyEmbyError(401, "UNAUTHENTICATED");
      const grant = grants.find((g) => g.grantId === binding.grantId && g.grantVersion === binding.grantVersion && g.storageId === binding.storageId);
      if (!grant || requestedSources.some((id) => { const source = decodeEmbyMediaSourceId(id); return !source || source.storageId !== binding.storageId || source.fileId !== binding.fileId; })) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
      access.selectStorage(grant.storageId);
      await access.check(grant);
      query.set("MediaSourceId", encodeEmbyMediaSourceId(binding.storageId, binding.fileId));
    }
    const currentAccess = access;
    // Never reuse the original account catalog: it contains personal progress and tokens.
    const { catalogCache: _catalogCache, ...uncachedContext } = modeContext;
    const memberContext: VirtualEmbyContext = {
      ...uncachedContext, repository: scoped, onlyMediaSource: isShort, protectImages: true,
      familyPlaybackBinding: (storageId, fileId) => {
        const grant = grants.find((g) => g.storageId === storageId);
        if (!grant) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
        return { storageId, fileId, grantId: grant.grantId, grantVersion: grant.grantVersion };
      },
      verifyFamilyBinding: async (id, f) => {
        if (id !== account.id || !f) return false;
        const grant = grants.find((g) => g.grantId === f.grantId && g.grantVersion === f.grantVersion && g.storageId === f.storageId);
        if (!grant) return false;
        await currentAccess.check(grant);
        return true;
      },
      resolveDownloadLink: async (input) => {
        const grant = currentAccess.selectStorage(input.storage.id);
        await currentAccess.check(grant);
        const link = await ctx.resolveDownloadLink(input);
        await currentAccess.check(grant);
        return link;
      },
      withPlaybackProgress: async (itemId, mediaSourceId, fn) => {
        const copies = (await loadPlayableCopiesForItem(scoped, account.id, itemId)).filter((c) => c.storage.status === "active" && ((ctx.allowProxyStreams ?? true) || isDirectRedirectProvider(c.storage.provider)));
        const decoded = mediaSourceId ? decodeEmbyMediaSourceId(mediaSourceId) : null;
        if (mediaSourceId && !decoded) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
        const candidates = decoded ? copies.filter((c) => c.storage.id === decoded.storageId && c.fileId === decoded.fileId) : copies;
        if (!candidates.length) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
        // A title may exist on multiple grants. Lock only a real playable copy's grant.
        const copy = candidates[0]!;
        const grant = currentAccess.selectStorage(copy.storage.id);
        return withFamilyProgressTransaction(account.id, [grant], async (tx) => {
          await assertFamilyCopyInTransaction(tx, grant.ownerId, itemId, copy);
          return fn(familyProgressRepository(scoped, tx, account.id));
        });
      },
    };
    if (lower[3] === "subtitles" && segments[2]) {
      const source = decodeEmbyMediaSourceId(segments[2]);
      if (!source) throw new FamilyEmbyError(404, "RESOURCE_NOT_FOUND");
      currentAccess.selectStorage(source.storageId);
    }
    await currentAccess.check();
    const memberRequest = { ...req, query };
    await validateResources(memberRequest, scoped, account.id, ctx.allowProxyStreams ?? true);
    const result = await handleVirtualEmbyRequest(memberRequest, memberContext);
    await currentAccess.check();
    if (result.kind === "proxy" || result.kind === "subtitle-proxy") {
      const grant = currentAccess.selectStorage(result.storage.id);
      await currentAccess.check(grant);
    }
    // Returned provider errors are not thrown: sanitize them at the member boundary.
    const safeResult: VirtualEmbyResult = result.kind === "json" && result.status >= 400
      ? { ...result, body: { error: "Resource unavailable" } }
      : result.kind === "text" && result.status >= 400 ? { ...result, body: "Resource unavailable" } : result;
    return { result: safeResult, access };
  } catch (error) {
    const candidate = error as { status?: unknown; code?: unknown };
    const status = typeof candidate.status === "number" && [400, 401, 403, 404, 503].includes(candidate.status) ? candidate.status : 503;
    return { result: { kind: "json", status, body: { error: status === 503 ? "Family authorization or media unavailable" : "Resource unavailable" }, headers: { "Cache-Control": "private, no-store" } }, access: null };
  }
}
