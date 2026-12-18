"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Film,
  FolderOpen,
  HardDrive,
  LoaderCircle,
  LogIn,
  RefreshCw,
  ShieldOff,
  X,
} from "lucide-react";
import { getFamilyGrantMedia, getFamilyOverview } from "../lib/family-share-client";
import {
  FAMILY_MEDIA_STATE_COPY,
  formatErrorWithRequestId,
  formatMediaTypeLabel,
} from "../lib/family-share-copy";
import {
  deriveMergedOverview,
  parseGrantVersion,
  type FamilyGrantStateView,
  type FamilyMediaPage,
  type FamilyOverview,
} from "../lib/family-share-types";

export interface FamilySharedLibrarySectionProps {
  isOwner: boolean;
  /** When true, renders nothing if sharingState === "none" (used for independent multi-user accounts with own drives). */
  compactWhenNone?: boolean;
}

interface MediaLoadError {
  status: number;
  code: string | null;
  message: string;
  requestId: string | null;
}

interface GrantMediaState {
  pageData: FamilyMediaPage | null;
  page: number;
  loading: boolean;
  error: MediaLoadError | null;
  revokedNotice: string | null;
}

function defaultGrantDriveLabel(grant: FamilyGrantStateView): string {
  return `共享网盘 ${grant.storageId}`;
}

export function StaleCacheBanner() {
  return (
    <div className="family-banner tone-warning" role="alert">
      <AlertTriangle size={15} aria-hidden />
      <span>{FAMILY_MEDIA_STATE_COPY.s4Error.staleCacheWarning}</span>
    </div>
  );
}

export function FamilySharedLibrarySection({
  isOwner,
  compactWhenNone = false,
}: FamilySharedLibrarySectionProps) {
  const [overview, setOverview] = useState<FamilyOverview | null>(null);
  const grantsByIdRef = useRef<Map<string, FamilyGrantStateView>>(new Map());
  const highestVersionByIdRef = useRef<Map<string, bigint>>(new Map());

  const [loadingOverview, setLoadingOverview] = useState(true);
  const [refreshingOverview, setRefreshingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<MediaLoadError | null>(null);

  // Media lists strictly keyed by grantId so revoking one grant NEVER clears sibling active grants
  const [mediaByGrantId, setMediaByGrantId] = useState<Record<string, GrantMediaState>>({});
  const [dismissedRevokedIds, setDismissedRevokedIds] = useState<Record<string, boolean>>({});
  const [selectedGrantId, setSelectedGrantId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeControllersRef = useRef<Set<AbortController>>(new Set());

  const registerController = useCallback((): AbortController => {
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseController = useCallback((controller: AbortController) => {
    activeControllersRef.current.delete(controller);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of activeControllersRef.current) {
        controller.abort();
      }
      activeControllersRef.current.clear();
    };
  }, []);

  const loadOverview = useCallback(
    async (options?: { initial?: boolean }) => {
      if (!options?.initial) {
        setRefreshingOverview(true);
      }
      const controller = registerController();
      try {
        const res = await getFamilyOverview(controller.signal);
        if (!mountedRef.current) return;

        if (!res.ok) {
          setOverviewError({
            status: res.status,
            code: res.error?.code ?? null,
            message: res.message,
            requestId: res.requestId,
          });
          return;
        }

        setOverviewError(null);
        const merged = deriveMergedOverview(
          grantsByIdRef.current,
          highestVersionByIdRef.current,
          res.data,
        );
        grantsByIdRef.current = merged.grantsById;
        highestVersionByIdRef.current = merged.highestVersionById;
        setOverview(merged.overview);

        // Immediately purge accessible media lists for any grant whose authoritative state is revoked,
        // while keeping all sibling active grants untouched.
        const revokedIds = new Set(
          merged.overview.grants
            .filter((g) => g.grantState === "revoked")
            .map((g) => g.grantId),
        );
        if (revokedIds.size > 0) {
          setMediaByGrantId((prev) => {
            let changed = false;
            const next: Record<string, GrantMediaState> = { ...prev };
            for (const id of revokedIds) {
              if (next[id]?.pageData) {
                next[id] = {
                  ...next[id]!,
                  pageData: null,
                  loading: false,
                  error: null,
                };
                changed = true;
              }
            }
            return changed ? next : prev;
          });
        }

        setSelectedGrantId((prev) => {
          const activeList = merged.overview.grants.filter((g) => g.grantState === "active");
          if (prev && activeList.some((g) => g.grantId === prev)) {
            return prev;
          }
          return activeList[0]?.grantId ?? null;
        });
      } finally {
        releaseController(controller);
        if (mountedRef.current) {
          setLoadingOverview(false);
          setRefreshingOverview(false);
        }
      }
    },
    [registerController, releaseController],
  );

  useEffect(() => {
    void loadOverview({ initial: true });
  }, [loadOverview]);

  const loadGrantMedia = useCallback(
    async (grant: FamilyGrantStateView, page: number) => {
      if (grant.grantState !== "active") return;
      setMediaByGrantId((prev) => ({
        ...prev,
        [grant.grantId]: {
          pageData: prev[grant.grantId]?.pageData ?? null,
          page,
          loading: true,
          error: null,
          revokedNotice: null,
        },
      }));

      const controller = registerController();
      try {
        const res = await getFamilyGrantMedia(grant.grantId, {
          page,
          pageSize: 20,
          signal: controller.signal,
        });
        if (!mountedRef.current) return;

        if (!res.ok) {
          // 403 SHARE_REVOKED: immediately clear ONLY this grant's media and refresh authoritative overview
          if (res.status === 403 && res.error?.code === "SHARE_REVOKED") {
            setMediaByGrantId((prev) => ({
              ...prev,
              [grant.grantId]: {
                pageData: null,
                page: 1,
                loading: false,
                error: null,
                revokedNotice: FAMILY_MEDIA_STATE_COPY.s3Revoked.permissionChangedNotice,
              },
            }));
            void loadOverview();
            return;
          }

          setMediaByGrantId((prev) => ({
            ...prev,
            [grant.grantId]: {
              pageData: prev[grant.grantId]?.pageData ?? null,
              page,
              loading: false,
              error: {
                status: res.status,
                code: res.error?.code ?? null,
                message: res.message,
                requestId: res.requestId,
              },
              revokedNotice: null,
            },
          }));
          return;
        }

        // Enforce monotonic BigInt(grantVersion) guard on incoming media snapshot
        const knownHighest = highestVersionByIdRef.current.get(grant.grantId);
        const pageVersion = parseGrantVersion(res.data.grantVersion);
        if (knownHighest !== undefined && pageVersion !== null && pageVersion < knownHighest) {
          setMediaByGrantId((prev) => ({
            ...prev,
            [grant.grantId]: {
              pageData: prev[grant.grantId]?.pageData ?? null,
              page,
              loading: false,
              error: null,
              revokedNotice: null,
            },
          }));
          return;
        }
        if (pageVersion !== null && (knownHighest === undefined || pageVersion > knownHighest)) {
          highestVersionByIdRef.current.set(grant.grantId, pageVersion);
        }

        setMediaByGrantId((prev) => ({
          ...prev,
          [grant.grantId]: {
            pageData: res.data,
            page: res.data.page,
            loading: false,
            error: null,
            revokedNotice: null,
          },
        }));
      } finally {
        releaseController(controller);
      }
    },
    [loadOverview, registerController, releaseController],
  );

  const activeGrants = useMemo(
    () => (overview?.grants ?? []).filter((g) => g.grantState === "active"),
    [overview],
  );
  const revokedGrants = useMemo(
    () => (overview?.grants ?? []).filter((g) => g.grantState === "revoked"),
    [overview],
  );

  const currentActiveGrant = useMemo(() => {
    if (activeGrants.length === 0) return null;
    return activeGrants.find((g) => g.grantId === selectedGrantId) ?? activeGrants[0]!;
  }, [activeGrants, selectedGrantId]);

  useEffect(() => {
    if (!currentActiveGrant) return;
    if (currentActiveGrant.mediaState === "empty") return;
    const existing = mediaByGrantId[currentActiveGrant.grantId];
    if (!existing) {
      void loadGrantMedia(currentActiveGrant, 1);
    }
  }, [currentActiveGrant, loadGrantMedia, mediaByGrantId]);

  // Initial loading skeleton
  if (loadingOverview) {
    return (
      <section className="library-surface" aria-busy="true">
        <div className="skeleton skeleton-heading" />
        <div className="poster-wall">
          <div className="skeleton skeleton-poster" />
          <div className="skeleton skeleton-poster" />
          <div className="skeleton skeleton-poster" />
          <div className="skeleton skeleton-poster" />
        </div>
      </section>
    );
  }

  // S4: Initial overview failed with no prior data (NEVER disguise as S1/S2/S3)
  if (!overview && overviewError) {
    if (overviewError.status === 401) {
      return (
        <section className="library-surface">
          <div className="quiet-state" role="alert">
            <LogIn size={24} aria-hidden />
            <strong>{FAMILY_MEDIA_STATE_COPY.unauthenticated.title}</strong>
            <span>{FAMILY_MEDIA_STATE_COPY.unauthenticated.description}</span>
            <a className="primary-button" href="/login">
              {FAMILY_MEDIA_STATE_COPY.unauthenticated.loginLabel}
            </a>
          </div>
        </section>
      );
    }
    return (
      <section className="library-surface">
        <div className="quiet-state" role="alert">
          <AlertTriangle size={24} aria-hidden />
          <strong>{FAMILY_MEDIA_STATE_COPY.s4Error.title}</strong>
          <span>
            {formatErrorWithRequestId(
              FAMILY_MEDIA_STATE_COPY.s4Error.description,
              overviewError.requestId,
            )}
          </span>
          <button
            type="button"
            className="primary-button"
            disabled={refreshingOverview}
            onClick={() => {
              void loadOverview();
            }}
          >
            {refreshingOverview ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            {FAMILY_MEDIA_STATE_COPY.s4Error.reloadLabel}
          </button>
        </div>
      </section>
    );
  }

  if (!overview) {
    return null;
  }

  // S1: Never granted any share (sharingState === "none")
  if (overview.sharingState === "none") {
    if (compactWhenNone) {
      return null;
    }
    return (
      <section className="library-surface">
        {overviewError ? <StaleCacheBanner /> : null}
        <div className="quiet-state">
          <HardDrive size={24} aria-hidden />
          <strong>{FAMILY_MEDIA_STATE_COPY.s1None.title}</strong>
          <span>{FAMILY_MEDIA_STATE_COPY.s1None.description}</span>
          <button
            type="button"
            className="secondary-button"
            disabled={refreshingOverview}
            onClick={() => {
              void loadOverview();
            }}
          >
            {refreshingOverview ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            {FAMILY_MEDIA_STATE_COPY.s1None.refreshLabel}
          </button>
        </div>
      </section>
    );
  }

  // S3 (all revoked): sharingState === "revoked"
  if (overview.sharingState === "revoked" && activeGrants.length === 0) {
    return (
      <section className="library-surface">
        {overviewError ? <StaleCacheBanner /> : null}
        <div className="quiet-state">
          <ShieldOff size={24} aria-hidden />
          <strong>
            {revokedGrants.length === 1
              ? FAMILY_MEDIA_STATE_COPY.s3Revoked.title(defaultGrantDriveLabel(revokedGrants[0]!))
              : FAMILY_MEDIA_STATE_COPY.s3Revoked.allRevokedTitle}
          </strong>
          <span>{FAMILY_MEDIA_STATE_COPY.s3Revoked.description}</span>
          <button
            type="button"
            className="secondary-button"
            disabled={refreshingOverview}
            onClick={() => {
              void loadOverview();
            }}
          >
            {refreshingOverview ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <RefreshCw size={14} aria-hidden />
            )}
            {FAMILY_MEDIA_STATE_COPY.s1None.refreshLabel}
          </button>
        </div>
      </section>
    );
  }

  // Active sharing view (may coexist with one or more revoked grants)
  const visibleRevokedGrants = revokedGrants.filter((g) => !dismissedRevokedIds[g.grantId]);
  const currentMedia = currentActiveGrant ? mediaByGrantId[currentActiveGrant.grantId] : undefined;
  const totalPages =
    currentMedia?.pageData && currentMedia.pageData.pageSize > 0
      ? Math.max(1, Math.ceil(currentMedia.pageData.total / currentMedia.pageData.pageSize))
      : 1;

  return (
    <section className="library-surface family-library-surface">
      <div className="section-heading library-heading">
        <div>
          <h2>家庭共享片库</h2>
          <p>
            仅展示当前有效共享的已入库可播放内容；观看进度按本人账号独立保存
          </p>
        </div>
        <button
          type="button"
          className="secondary-button"
          disabled={refreshingOverview}
          onClick={() => {
            void loadOverview();
            if (currentActiveGrant && currentActiveGrant.mediaState !== "empty") {
              void loadGrantMedia(currentActiveGrant, currentMedia?.page ?? 1);
            }
          }}
        >
          {refreshingOverview ? (
            <LoaderCircle size={13} className="spin" aria-hidden />
          ) : (
            <RefreshCw size={13} aria-hidden />
          )}
          刷新
        </button>
      </div>

      {/* S4 stale cache warning if overview refresh failed while showing prior grants */}
      {overviewError ? (
        <div className="family-stack-sm">
          <StaleCacheBanner />
          <div className="family-banner tone-danger" role="alert">
            <AlertTriangle size={15} aria-hidden />
            <span>
              {formatErrorWithRequestId(
                FAMILY_MEDIA_STATE_COPY.s4Error.description,
                overviewError.requestId,
              )}
            </span>
          </div>
        </div>
      ) : null}

      {/* Mixed state: dismissible S3 notice cards for revoked grants without affecting active grants */}
      {visibleRevokedGrants.length > 0 ? (
        <div className="family-stack-sm">
          {visibleRevokedGrants.map((grant) => (
            <div key={grant.grantId} className="family-banner tone-warning" role="status">
              <ShieldOff size={15} aria-hidden />
              <span style={{ flex: 1 }}>
                <strong>
                  {FAMILY_MEDIA_STATE_COPY.s3Revoked.title(defaultGrantDriveLabel(grant))}
                </strong>
                ：{FAMILY_MEDIA_STATE_COPY.s3Revoked.description}
              </span>
              <button
                type="button"
                className="family-op-dismiss"
                aria-label={FAMILY_MEDIA_STATE_COPY.s3Revoked.dismissLabel}
                onClick={() =>
                  setDismissedRevokedIds((prev) => ({ ...prev, [grant.grantId]: true }))
                }
              >
                <X size={14} aria-hidden />
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {/* Grant switcher pills when member holds multiple active shared drives */}
      {activeGrants.length > 1 ? (
        <div className="family-grant-tabs" role="tablist" aria-label="已共享网盘列表">
          {activeGrants.map((grant) => {
            const active = grant.grantId === currentActiveGrant?.grantId;
            return (
              <button
                key={grant.grantId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`filter-pill${active ? " is-active" : ""}`}
                onClick={() => setSelectedGrantId(grant.grantId)}
              >
                {defaultGrantDriveLabel(grant)}
                {grant.totalMedia !== null ? ` · ${grant.totalMedia}` : ""}
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Selected active grant surface */}
      {currentActiveGrant ? (
        <div className="family-grant-body">
          {currentMedia?.revokedNotice ? (
            <div className="family-banner tone-warning" role="alert">
              <ShieldOff size={15} aria-hidden />
              <span>{currentMedia.revokedNotice}</span>
            </div>
          ) : null}

          {/* S2: Authoritative active grant with empty mediaState */}
          {currentActiveGrant.mediaState === "empty" ? (
            <div className="quiet-state">
              <FolderOpen size={24} aria-hidden />
              <strong>{FAMILY_MEDIA_STATE_COPY.s2Empty.title}</strong>
              <span>
                {isOwner
                  ? FAMILY_MEDIA_STATE_COPY.s2Empty.ownerDescription
                  : FAMILY_MEDIA_STATE_COPY.s2Empty.memberDescription(
                      defaultGrantDriveLabel(currentActiveGrant),
                    )}
              </span>
              <div className="family-share-actions">
                <button
                  type="button"
                  className="secondary-button"
                  disabled={refreshingOverview}
                  onClick={() => {
                    void loadOverview();
                  }}
                >
                  <RefreshCw size={13} aria-hidden />
                  {FAMILY_MEDIA_STATE_COPY.s2Empty.refreshLabel}
                </button>
                {isOwner ? (
                  <Link className="primary-button" href="/">
                    {FAMILY_MEDIA_STATE_COPY.s2Empty.ownerManageLabel}
                  </Link>
                ) : null}
              </div>
            </div>
          ) : currentMedia?.error && !currentMedia.pageData ? (
            /* S4: Media fetch failed with no prior page data */
            currentMedia.error.status === 401 ? (
              <div className="quiet-state" role="alert">
                <LogIn size={24} aria-hidden />
                <strong>{FAMILY_MEDIA_STATE_COPY.unauthenticated.title}</strong>
                <span>{FAMILY_MEDIA_STATE_COPY.unauthenticated.description}</span>
                <a className="primary-button" href="/login">
                  {FAMILY_MEDIA_STATE_COPY.unauthenticated.loginLabel}
                </a>
              </div>
            ) : currentMedia.error.status === 404 ? (
              <div className="quiet-state" role="alert">
                <AlertTriangle size={24} aria-hidden />
                <strong>{FAMILY_MEDIA_STATE_COPY.notFound.title}</strong>
                <span>{FAMILY_MEDIA_STATE_COPY.notFound.description}</span>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => {
                    void loadOverview();
                  }}
                >
                  <RefreshCw size={13} aria-hidden />
                  {FAMILY_MEDIA_STATE_COPY.notFound.refreshLabel}
                </button>
              </div>
            ) : (
              <div className="quiet-state" role="alert">
                <AlertTriangle size={24} aria-hidden />
                <strong>{FAMILY_MEDIA_STATE_COPY.s4Error.title}</strong>
                <span>
                  {formatErrorWithRequestId(
                    FAMILY_MEDIA_STATE_COPY.s4Error.description,
                    currentMedia.error.requestId,
                  )}
                </span>
                <button
                  type="button"
                  className="primary-button"
                  disabled={currentMedia.loading}
                  onClick={() => {
                    void loadGrantMedia(currentActiveGrant, currentMedia.page);
                  }}
                >
                  {currentMedia.loading ? (
                    <LoaderCircle size={14} className="spin" aria-hidden />
                  ) : (
                    <RefreshCw size={14} aria-hidden />
                  )}
                  {FAMILY_MEDIA_STATE_COPY.s4Error.reloadLabel}
                </button>
              </div>
            )
          ) : currentMedia?.loading && !currentMedia.pageData ? (
            <div className="poster-wall" aria-busy="true">
              <div className="skeleton skeleton-poster" />
              <div className="skeleton skeleton-poster" />
              <div className="skeleton skeleton-poster" />
              <div className="skeleton skeleton-poster" />
            </div>
          ) : currentMedia?.pageData ? (
            <>
              {/* S4 stale cache warning when refresh failed while retaining previously loaded list */}
              {currentMedia.error ? (
                <div className="family-stack-sm">
                  <StaleCacheBanner />
                  <div className="family-banner tone-danger" role="alert">
                    <AlertTriangle size={15} aria-hidden />
                    <span>
                      {formatErrorWithRequestId(
                        FAMILY_MEDIA_STATE_COPY.s4Error.description,
                        currentMedia.error.requestId,
                      )}
                    </span>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        void loadGrantMedia(currentActiveGrant, currentMedia.page);
                      }}
                    >
                      {FAMILY_MEDIA_STATE_COPY.s4Error.reloadLabel}
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Empty pagination page != empty drive */}
              {currentMedia.pageData.items.length === 0 && currentMedia.pageData.total > 0 ? (
                <div className="quiet-state compact">
                  <FolderOpen size={20} aria-hidden />
                  <strong>{FAMILY_MEDIA_STATE_COPY.s2PageEmpty.title}</strong>
                  <span>{FAMILY_MEDIA_STATE_COPY.s2PageEmpty.description}</span>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => {
                      void loadGrantMedia(currentActiveGrant, 1);
                    }}
                  >
                    {FAMILY_MEDIA_STATE_COPY.s2PageEmpty.backToFirstPage}
                  </button>
                </div>
              ) : (
                <>
                  <div className="family-media-grid">
                    {currentMedia.pageData.items.map((item) => (
                      <article key={item.itemId} className="family-media-card">
                        <div className="family-media-card-head">
                          <span className="family-media-icon" aria-hidden>
                            <Film size={15} />
                          </span>
                          <span className="hub-badge tone-muted">
                            {formatMediaTypeLabel(item.mediaType)}
                          </span>
                        </div>
                        <h3 className="family-media-title">{item.name}</h3>
                        <p className="family-media-meta">
                          版本 v{currentMedia.pageData!.grantVersion}
                        </p>
                      </article>
                    ))}
                  </div>

                  {totalPages > 1 ? (
                    <div className="family-pagination">
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={currentMedia.loading || currentMedia.pageData.page <= 1}
                        onClick={() => {
                          void loadGrantMedia(
                            currentActiveGrant,
                            Math.max(1, currentMedia.pageData!.page - 1),
                          );
                        }}
                      >
                        上一页
                      </button>
                      <span className="panel-note">
                        第 {currentMedia.pageData.page} / {totalPages} 页 · 共{" "}
                        {currentMedia.pageData.total} 项
                      </span>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={currentMedia.loading || currentMedia.pageData.page >= totalPages}
                        onClick={() => {
                          void loadGrantMedia(currentActiveGrant, currentMedia.pageData!.page + 1);
                        }}
                      >
                        下一页
                      </button>
                    </div>
                  ) : null}
                </>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
