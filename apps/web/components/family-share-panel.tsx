"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  HardDrive,
  Info,
  LoaderCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  UserPlus,
  X,
} from "lucide-react";
import {
  VERIFY_BACKOFF_MS,
  classifyRevokeResponse,
  createFamilyMember,
  getFamilyOperationById,
  getFamilyOperationByKey,
  grantFamilyStorage,
  listFamilyGrants,
  listFamilyMembers,
  revokeFamilyGrant,
  setFamilyMemberStatus,
} from "../lib/family-share-client";
import {
  FAMILY_PANEL_COPY,
  REVOKE_CONFIRM_COPY,
  REVOKE_OUTCOME_COPY,
  formatErrorWithRequestId,
} from "../lib/family-share-copy";
import {
  generateIdempotencyKey,
  mergeGrantListMonotonic,
  type FamilyGrant,
  type FamilyMember,
  type OwnerDriveOption,
} from "../lib/family-share-types";

export interface FamilySharePanelProps {
  ownerDrives: OwnerDriveOption[];
}

interface RevokeOperationRecord {
  idempotencyKey: string;
  grantId: string;
  expectedGrantVersion: string;
  memberName: string;
  driveLabel: string;
  outcome: "committed" | "not_committed" | "unknown";
  operationId: string | null;
  committedGrantVersion: string | null;
  errorCode: string | null;
  requestId: string | null;
  hasPersistentNotCommittedRecord: boolean;
  verifying: boolean;
  verifyAttempt: number;
  verifyExhausted: boolean;
  refreshFailed: boolean;
  createdAtMs: number;
}

interface BannerMessage {
  tone: "info" | "success" | "error" | "warning";
  text: string;
}

function isValidUsernameInput(raw: string): boolean {
  if (raw.length < 2 || raw.length > 128) return false;
  if (raw !== raw.trim()) return false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

function formatDriveDisplay(drive: OwnerDriveOption | undefined, storageId: string): string {
  if (!drive) return `网盘 ${storageId}`;
  const base = drive.label?.trim() || drive.providerLabel;
  return drive.maskedUid ? `${base}（${drive.maskedUid}）` : base;
}

export function FamilySharePanel({ ownerDrives }: FamilySharePanelProps) {
  const [members, setMembers] = useState<FamilyMember[]>([]);
  const [grantsById, setGrantsById] = useState<Map<string, FamilyGrant>>(() => new Map());
  const highestVersionByIdRef = useRef<Map<string, bigint>>(new Map());

  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<{
    status: number;
    message: string;
    requestId: string | null;
  } | null>(null);

  // Create member form state
  const [newUsername, setNewUsername] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [creatingMember, setCreatingMember] = useState(false);
  const [memberBanner, setMemberBanner] = useState<BannerMessage | null>(null);

  // Per-member disable/enable busy tracker
  const [busyMemberIds, setBusyMemberIds] = useState<Record<string, boolean>>({});

  // Grant creation / re-grant selector state
  const [selectedMemberId, setSelectedMemberId] = useState("");
  const [selectedStorageId, setSelectedStorageId] = useState(ownerDrives[0]?.id ?? "");
  const [grantSubmittingKey, setGrantSubmittingKey] = useState<string | null>(null);
  const [grantBanner, setGrantBanner] = useState<BannerMessage | null>(null);

  // Revoke confirmation modal target
  const [pendingRevokeTarget, setPendingRevokeTarget] = useState<{
    grant: FamilyGrant;
    memberName: string;
    driveLabel: string;
  } | null>(null);
  const [revokeSubmitting, setRevokeSubmitting] = useState(false);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  // Decoupled revoke operation feedback log (historical outcomes != current grant state)
  const [revokeOps, setRevokeOps] = useState<RevokeOperationRecord[]>([]);

  const mountedRef = useRef(true);
  const activeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const activeControllersRef = useRef<Set<AbortController>>(new Set());

  const driveById = useMemo(() => {
    const map = new Map<string, OwnerDriveOption>();
    for (const d of ownerDrives) {
      map.set(d.id, d);
    }
    return map;
  }, [ownerDrives]);

  const memberById = useMemo(() => {
    const map = new Map<string, FamilyMember>();
    for (const m of members) {
      map.set(m.memberId, m);
    }
    return map;
  }, [members]);

  const grants = useMemo(
    () => [...grantsById.values()].sort((a, b) => a.grantId.localeCompare(b.grantId)),
    [grantsById],
  );

  const registerController = useCallback((): AbortController => {
    const controller = new AbortController();
    activeControllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseController = useCallback((controller: AbortController) => {
    activeControllersRef.current.delete(controller);
  }, []);

  const clearTimerForKey = useCallback((key: string) => {
    const existing = activeTimersRef.current.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      activeTimersRef.current.delete(key);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const timer of activeTimersRef.current.values()) {
        clearTimeout(timer);
      }
      activeTimersRef.current.clear();
      for (const controller of activeControllersRef.current) {
        controller.abort();
      }
      activeControllersRef.current.clear();
    };
  }, []);

  // Keep native <dialog> synchronized with pendingRevokeTarget
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (pendingRevokeTarget && !dialog.open) {
      dialog.showModal();
    } else if (!pendingRevokeTarget && dialog.open) {
      dialog.close();
    }
  }, [pendingRevokeTarget]);

  const refreshAuthoritativeState = useCallback(
    async (options?: { silentInitial?: boolean }): Promise<boolean> => {
      if (!options?.silentInitial) {
        setRefreshing(true);
      }
      const controller = registerController();
      try {
        const [membersRes, grantsRes] = await Promise.all([
          listFamilyMembers(controller.signal),
          listFamilyGrants(controller.signal),
        ]);
        if (!mountedRef.current) return false;

        if (!membersRes.ok || !grantsRes.ok) {
          const failed = !membersRes.ok ? membersRes : grantsRes;
          if (!failed.ok) {
            setLoadError({
              status: failed.status,
              message: failed.message,
              requestId: failed.requestId,
            });
          }
          return false;
        }

        setLoadError(null);
        setMembers(membersRes.data.items);
        setGrantsById((prev) => {
          const merged = mergeGrantListMonotonic(
            prev,
            highestVersionByIdRef.current,
            grantsRes.data.items,
          );
          highestVersionByIdRef.current = merged.highestVersionById;
          return merged.grantsById;
        });

        setSelectedMemberId((prev) => {
          if (prev && membersRes.data.items.some((m) => m.memberId === prev)) {
            return prev;
          }
          return membersRes.data.items[0]?.memberId ?? "";
        });

        return true;
      } finally {
        releaseController(controller);
        if (mountedRef.current) {
          setInitialLoading(false);
          setRefreshing(false);
        }
      }
    },
    [registerController, releaseController],
  );

  useEffect(() => {
    void refreshAuthoritativeState({ silentInitial: true });
  }, [refreshAuthoritativeState]);

  const updateRevokeOp = useCallback(
    (idempotencyKey: string, updater: (prev: RevokeOperationRecord) => RevokeOperationRecord) => {
      setRevokeOps((list) =>
        list.map((item) => (item.idempotencyKey === idempotencyKey ? updater(item) : item)),
      );
    },
    [],
  );

  const runBoundedVerification = useCallback(
    (idempotencyKey: string, knownOperationId: string | null) => {
      clearTimerForKey(idempotencyKey);

      const attemptVerify = async (attemptIndex: number, currentOpId: string | null) => {
        if (!mountedRef.current) return;

        updateRevokeOp(idempotencyKey, (prev) => ({
          ...prev,
          verifying: true,
          verifyAttempt: attemptIndex + 1,
          verifyExhausted: false,
        }));

        const controller = registerController();
        try {
          const res = currentOpId
            ? await getFamilyOperationById(currentOpId, controller.signal)
            : await getFamilyOperationByKey("share_revoke", idempotencyKey, controller.signal);

          if (!mountedRef.current) return;

          if (res.ok) {
            const op = res.data;
            if (op.outcome === "committed") {
              updateRevokeOp(idempotencyKey, (prev) => ({
                ...prev,
                outcome: "committed",
                operationId: op.operationId ?? prev.operationId,
                committedGrantVersion: op.committedGrantVersion ?? prev.committedGrantVersion,
                errorCode: null,
                requestId: op.requestId,
                verifying: false,
                verifyExhausted: false,
              }));
              const refreshed = await refreshAuthoritativeState();
              if (mountedRef.current && !refreshed) {
                updateRevokeOp(idempotencyKey, (prev) => ({
                  ...prev,
                  refreshFailed: true,
                }));
              }
              return;
            }

            if (op.outcome === "not_committed") {
              updateRevokeOp(idempotencyKey, (prev) => ({
                ...prev,
                outcome: "not_committed",
                operationId: op.operationId ?? prev.operationId,
                errorCode: op.errorCode ?? prev.errorCode,
                requestId: op.requestId,
                hasPersistentNotCommittedRecord: op.operationId !== null,
                verifying: false,
                verifyExhausted: false,
              }));
              return;
            }

            // outcome is "unknown" or "pending": keep unknown, schedule next bounded check if attempts remain
            const nextOpId = op.operationId ?? currentOpId;
            if (attemptIndex + 1 < VERIFY_BACKOFF_MS.length) {
              const delayMs = VERIFY_BACKOFF_MS[attemptIndex + 1]!;
              const timer = setTimeout(() => {
                activeTimersRef.current.delete(idempotencyKey);
                void attemptVerify(attemptIndex + 1, nextOpId);
              }, delayMs);
              activeTimersRef.current.set(idempotencyKey, timer);
              return;
            }

            updateRevokeOp(idempotencyKey, (prev) => ({
              ...prev,
              outcome: "unknown",
              operationId: nextOpId,
              requestId: op.requestId,
              verifying: false,
              verifyExhausted: true,
            }));
            return;
          }

          // Non-2xx during verification (e.g. 503 or network error): NEVER guess committed or not_committed.
          if (attemptIndex + 1 < VERIFY_BACKOFF_MS.length) {
            const delayMs = VERIFY_BACKOFF_MS[attemptIndex + 1]!;
            const timer = setTimeout(() => {
              activeTimersRef.current.delete(idempotencyKey);
              void attemptVerify(attemptIndex + 1, currentOpId);
            }, delayMs);
            activeTimersRef.current.set(idempotencyKey, timer);
            return;
          }

          updateRevokeOp(idempotencyKey, (prev) => ({
            ...prev,
            outcome: "unknown",
            requestId: res.requestId ?? prev.requestId,
            verifying: false,
            verifyExhausted: true,
          }));
        } finally {
          releaseController(controller);
        }
      };

      const firstDelay = VERIFY_BACKOFF_MS[0];
      updateRevokeOp(idempotencyKey, (prev) => ({
        ...prev,
        verifying: true,
        verifyAttempt: 1,
        verifyExhausted: false,
      }));
      const timer = setTimeout(() => {
        activeTimersRef.current.delete(idempotencyKey);
        void attemptVerify(0, knownOperationId);
      }, firstDelay);
      activeTimersRef.current.set(idempotencyKey, timer);
    },
    [
      clearTimerForKey,
      refreshAuthoritativeState,
      registerController,
      releaseController,
      updateRevokeOp,
    ],
  );

  const handleManualVerify = useCallback(
    async (op: RevokeOperationRecord) => {
      clearTimerForKey(op.idempotencyKey);
      updateRevokeOp(op.idempotencyKey, (prev) => ({
        ...prev,
        verifying: true,
        verifyExhausted: false,
      }));

      const controller = registerController();
      try {
        const res = op.operationId
          ? await getFamilyOperationById(op.operationId, controller.signal)
          : await getFamilyOperationByKey("share_revoke", op.idempotencyKey, controller.signal);

        if (!mountedRef.current) return;

        if (res.ok && res.data.outcome === "committed") {
          updateRevokeOp(op.idempotencyKey, (prev) => ({
            ...prev,
            outcome: "committed",
            operationId: res.data.operationId ?? prev.operationId,
            committedGrantVersion: res.data.committedGrantVersion ?? prev.committedGrantVersion,
            errorCode: null,
            requestId: res.data.requestId,
            verifying: false,
            verifyExhausted: false,
          }));
          const refreshed = await refreshAuthoritativeState();
          if (mountedRef.current && !refreshed) {
            updateRevokeOp(op.idempotencyKey, (prev) => ({ ...prev, refreshFailed: true }));
          }
          return;
        }

        if (res.ok && res.data.outcome === "not_committed") {
          updateRevokeOp(op.idempotencyKey, (prev) => ({
            ...prev,
            outcome: "not_committed",
            operationId: res.data.operationId ?? prev.operationId,
            errorCode: res.data.errorCode ?? prev.errorCode,
            requestId: res.data.requestId,
            hasPersistentNotCommittedRecord: res.data.operationId !== null,
            verifying: false,
            verifyExhausted: false,
          }));
          return;
        }

        updateRevokeOp(op.idempotencyKey, (prev) => ({
          ...prev,
          outcome: "unknown",
          requestId: res.ok ? res.data.requestId : (res.requestId ?? prev.requestId),
          verifying: false,
          verifyExhausted: true,
        }));
      } finally {
        releaseController(controller);
      }
    },
    [
      clearTimerForKey,
      refreshAuthoritativeState,
      registerController,
      releaseController,
      updateRevokeOp,
    ],
  );

  const executeRevokeRequest = useCallback(
    async (params: {
      grantId: string;
      expectedGrantVersion: string;
      memberName: string;
      driveLabel: string;
      idempotencyKey: string;
      isExistingOp: boolean;
    }) => {
      clearTimerForKey(params.idempotencyKey);
      const controller = registerController();
      try {
        const res = await revokeFamilyGrant(
          params.grantId,
          { expectedGrantVersion: params.expectedGrantVersion },
          params.idempotencyKey,
          controller.signal,
        );
        if (!mountedRef.current) return;

        const classified = classifyRevokeResponse(res);
        const record: RevokeOperationRecord = {
          idempotencyKey: params.idempotencyKey,
          grantId: params.grantId,
          expectedGrantVersion: params.expectedGrantVersion,
          memberName: params.memberName,
          driveLabel: params.driveLabel,
          outcome: classified.outcome,
          operationId: classified.operationId,
          committedGrantVersion: classified.committedGrantVersion,
          errorCode: classified.errorCode,
          requestId: classified.requestId,
          hasPersistentNotCommittedRecord: classified.hasPersistentNotCommittedRecord,
          verifying: classified.outcome === "unknown",
          verifyAttempt: classified.outcome === "unknown" ? 1 : 0,
          verifyExhausted: false,
          refreshFailed: false,
          createdAtMs: Date.now(),
        };

        setRevokeOps((prev) => {
          if (params.isExistingOp) {
            return prev.map((item) =>
              item.idempotencyKey === params.idempotencyKey ? record : item,
            );
          }
          return [record, ...prev].slice(0, 8);
        });

        if (classified.outcome === "committed") {
          const refreshed = await refreshAuthoritativeState();
          if (mountedRef.current && !refreshed) {
            updateRevokeOp(params.idempotencyKey, (prev) => ({
              ...prev,
              refreshFailed: true,
            }));
          }
        } else if (classified.outcome === "unknown") {
          runBoundedVerification(params.idempotencyKey, classified.operationId);
        }
      } finally {
        releaseController(controller);
      }
    },
    [
      clearTimerForKey,
      refreshAuthoritativeState,
      registerController,
      releaseController,
      runBoundedVerification,
      updateRevokeOp,
    ],
  );

  const handleConfirmRevoke = async () => {
    if (!pendingRevokeTarget || revokeSubmitting) return;
    const target = pendingRevokeTarget;
    setRevokeSubmitting(true);
    try {
      const idempotencyKey = generateIdempotencyKey("rev");
      setPendingRevokeTarget(null);
      await executeRevokeRequest({
        grantId: target.grant.grantId,
        expectedGrantVersion: target.grant.grantVersion,
        memberName: target.memberName,
        driveLabel: target.driveLabel,
        idempotencyKey,
        isExistingOp: false,
      });
    } finally {
      if (mountedRef.current) {
        setRevokeSubmitting(false);
      }
    }
  };

  const handleRetryRevokeWithOriginalKey = async (op: RevokeOperationRecord) => {
    updateRevokeOp(op.idempotencyKey, (prev) => ({
      ...prev,
      verifying: true,
      verifyExhausted: false,
    }));
    await executeRevokeRequest({
      grantId: op.grantId,
      expectedGrantVersion: op.expectedGrantVersion,
      memberName: op.memberName,
      driveLabel: op.driveLabel,
      idempotencyKey: op.idempotencyKey,
      isExistingOp: true,
    });
  };

  const handleCreateMember = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (creatingMember) return;
    setMemberBanner(null);

    if (!isValidUsernameInput(newUsername)) {
      setMemberBanner({
        tone: "error",
        text: "用户名需为 2–128 个字符，且不能包含首尾空格或控制字符。",
      });
      return;
    }
    if (newPassword.length < 6 || newPassword.length > 1024) {
      setMemberBanner({
        tone: "error",
        text: "初始密码长度需在 6–1024 个字符之间。",
      });
      return;
    }

    setCreatingMember(true);
    const controller = registerController();
    try {
      const key = generateIdempotencyKey("mem");
      const res = await createFamilyMember(
        { username: newUsername, password: newPassword },
        key,
        controller.signal,
      );
      if (!mountedRef.current) return;

      if (res.ok) {
        setNewUsername("");
        setNewPassword("");
        setMemberBanner({
          tone: "success",
          text: FAMILY_PANEL_COPY.memberCreatedHint(res.data.username),
        });
        await refreshAuthoritativeState();
      } else {
        setMemberBanner({
          tone: "error",
          text: formatErrorWithRequestId(res.message, res.requestId),
        });
      }
    } finally {
      releaseController(controller);
      if (mountedRef.current) {
        setCreatingMember(false);
      }
    }
  };

  const handleToggleMemberStatus = async (member: FamilyMember) => {
    if (busyMemberIds[member.memberId]) return;
    setMemberBanner(null);
    setBusyMemberIds((prev) => ({ ...prev, [member.memberId]: true }));
    const controller = registerController();
    try {
      const key = generateIdempotencyKey("mst");
      const nextDisabled = !member.isDisabled;
      const res = await setFamilyMemberStatus(
        member.memberId,
        { isDisabled: nextDisabled },
        key,
        controller.signal,
      );
      if (!mountedRef.current) return;

      if (res.ok) {
        setMemberBanner({
          tone: "info",
          text: nextDisabled
            ? `已停用家庭成员「${res.data.username}」：已注销其会话并轮换个人令牌，历史观看进度已保留。`
            : `已恢复启用家庭成员「${res.data.username}」（旧令牌不会自动恢复，需使用新令牌或重新登录）。`,
        });
        await refreshAuthoritativeState();
      } else {
        setMemberBanner({
          tone: "error",
          text: formatErrorWithRequestId(res.message, res.requestId),
        });
      }
    } finally {
      releaseController(controller);
      if (mountedRef.current) {
        setBusyMemberIds((prev) => ({ ...prev, [member.memberId]: false }));
      }
    }
  };

  const handleGrantStorage = async (params: {
    memberId: string;
    storageId: string;
    expectedGrantVersion: string | null;
    actionKey: string;
  }) => {
    if (grantSubmittingKey !== null) return;
    setGrantBanner(null);
    setGrantSubmittingKey(params.actionKey);
    const controller = registerController();
    try {
      const idempotencyKey = generateIdempotencyKey("gnt");
      const res = await grantFamilyStorage(
        {
          storageId: params.storageId,
          memberId: params.memberId,
          expectedGrantVersion: params.expectedGrantVersion,
        },
        idempotencyKey,
        controller.signal,
      );
      if (!mountedRef.current) return;

      const memberName = memberById.get(params.memberId)?.username ?? params.memberId;
      const driveLabel = formatDriveDisplay(driveById.get(params.storageId), params.storageId);

      if (res.ok) {
        const refreshed = await refreshAuthoritativeState();
        if (!mountedRef.current) return;
        setGrantBanner({
          tone: refreshed ? "success" : "warning",
          text: refreshed
            ? FAMILY_PANEL_COPY.grantCommittedHint(
                memberName,
                driveLabel,
                res.data.committedGrantVersion,
                res.data.changed,
              )
            : `${FAMILY_PANEL_COPY.grantCommittedHint(
                memberName,
                driveLabel,
                res.data.committedGrantVersion,
                res.data.changed,
              )} 但刷新最新列表失败，请点击刷新核对当前授权状态。`,
        });
      } else {
        setGrantBanner({
          tone: "error",
          text: formatErrorWithRequestId(
            res.error?.code === "GRANT_VERSION_CONFLICT"
              ? "授权版本已变化，请先刷新共享状态再重新操作。"
              : res.message,
            res.requestId,
          ),
        });
      }
    } finally {
      releaseController(controller);
      if (mountedRef.current) {
        setGrantSubmittingKey(null);
      }
    }
  };

  const existingGrantForSelection = useMemo(() => {
    if (!selectedMemberId || !selectedStorageId) return null;
    return (
      grants.find((g) => g.memberId === selectedMemberId && g.storageId === selectedStorageId) ??
      null
    );
  }, [grants, selectedMemberId, selectedStorageId]);

  if (initialLoading) {
    return (
      <div className="family-share-stack" aria-busy="true">
        <div className="skeleton skeleton-card" style={{ height: 76 }} />
        <div className="skeleton skeleton-card" style={{ height: 96 }} />
      </div>
    );
  }

  if (loadError && members.length === 0 && grants.length === 0) {
    return (
      <div className="quiet-state compact" role="alert">
        <AlertTriangle size={22} aria-hidden />
        <strong>
          {loadError.status === 401 ? "登录状态已失效" : "加载家庭共享信息失败"}
        </strong>
        <span>{formatErrorWithRequestId(loadError.message, loadError.requestId)}</span>
        <div className="family-share-actions">
          {loadError.status === 401 ? (
            <a href="/login" className="primary-button">
              前往登录
            </a>
          ) : (
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                void refreshAuthoritativeState();
              }}
              disabled={refreshing}
            >
              {refreshing ? <LoaderCircle size={14} className="spin" aria-hidden /> : <RefreshCw size={14} aria-hidden />}
              重试
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="family-share-stack">
      <div className="family-share-toolbar">
        <span className="panel-note">
          当前成员 {members.length} 位 · 授权记录 {grants.length} 条（单条网盘绑定粒度）
        </span>
        <button
          type="button"
          className="secondary-button"
          onClick={() => {
            void refreshAuthoritativeState();
          }}
          disabled={refreshing}
        >
          {refreshing ? (
            <LoaderCircle size={13} className="spin" aria-hidden />
          ) : (
            <RefreshCw size={13} aria-hidden />
          )}
          刷新共享状态
        </button>
      </div>

      {loadError ? (
        <div className="family-banner tone-warning" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <span>
            刷新最新共享状态失败：{formatErrorWithRequestId(loadError.message, loadError.requestId)}
            （下方仍为上次加载结果，不代表最新授权态）
          </span>
        </div>
      ) : null}

      {/* Decoupled Revoke Operation Feedback Cards */}
      {revokeOps.length > 0 ? (
        <div className="family-op-list" aria-live="polite">
          {revokeOps.map((op) => {
            const toneClass =
              op.outcome === "committed"
                ? "tone-info"
                : op.outcome === "not_committed"
                  ? "tone-danger"
                  : "tone-warning";
            const isVersionConflict = op.errorCode === "GRANT_VERSION_CONFLICT";
            const canRetryWithOriginalKey =
              op.outcome === "unknown" ||
              (op.outcome === "not_committed" &&
                !op.hasPersistentNotCommittedRecord &&
                !isVersionConflict);

            return (
              <div key={op.idempotencyKey} className={`family-op-card ${toneClass}`} role="status">
                <div className="family-op-head">
                  <span className="family-op-icon" aria-hidden>
                    {op.outcome === "committed" ? (
                      <Info size={16} />
                    ) : op.outcome === "not_committed" ? (
                      <ShieldAlert size={16} />
                    ) : (
                      <AlertTriangle size={16} />
                    )}
                  </span>
                  <div className="family-op-body">
                    <strong className="family-op-title">
                      {op.outcome === "committed"
                        ? REVOKE_OUTCOME_COPY.committed.headline(op.memberName, op.driveLabel)
                        : op.outcome === "not_committed"
                          ? REVOKE_OUTCOME_COPY.notCommitted.headline
                          : op.verifying
                            ? REVOKE_OUTCOME_COPY.unknown.verifyingHeadline
                            : REVOKE_OUTCOME_COPY.unknown.unresolvedHeadline}
                    </strong>
                    <p className="family-op-detail">
                      {op.outcome === "committed"
                        ? op.refreshFailed
                          ? REVOKE_OUTCOME_COPY.committed.refreshFailedDetail
                          : REVOKE_OUTCOME_COPY.committed.detail
                        : op.outcome === "not_committed"
                          ? isVersionConflict
                            ? `${REVOKE_OUTCOME_COPY.notCommitted.detail} ${REVOKE_OUTCOME_COPY.notCommitted.versionConflictDetail}`
                            : REVOKE_OUTCOME_COPY.notCommitted.detail
                          : op.verifying
                            ? REVOKE_OUTCOME_COPY.unknown.verifyingDetail(
                                op.verifyAttempt,
                                VERIFY_BACKOFF_MS.length,
                              )
                            : REVOKE_OUTCOME_COPY.unknown.unresolvedDetail}
                    </p>
                    <p className="family-op-meta">
                      目标版本 v{op.expectedGrantVersion}
                      {op.committedGrantVersion ? ` → 已提交 v${op.committedGrantVersion}` : ""}
                      {op.operationId ? ` · 操作 ${op.operationId.slice(0, 8)}` : ""}
                      {op.requestId ? ` · 请求 ${op.requestId.slice(0, 8)}` : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="family-op-dismiss"
                    aria-label={REVOKE_OUTCOME_COPY.actions.dismissNotice}
                    onClick={() => {
                      clearTimerForKey(op.idempotencyKey);
                      setRevokeOps((prev) =>
                        prev.filter((item) => item.idempotencyKey !== op.idempotencyKey),
                      );
                    }}
                  >
                    <X size={14} aria-hidden />
                  </button>
                </div>

                <div className="family-op-actions">
                  {op.outcome === "committed" && op.refreshFailed ? (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => {
                        void refreshAuthoritativeState();
                      }}
                      disabled={refreshing}
                    >
                      <RefreshCw size={13} aria-hidden />
                      {REVOKE_OUTCOME_COPY.actions.refreshState}
                    </button>
                  ) : null}

                  {op.outcome === "not_committed" ? (
                    <>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => {
                          void refreshAuthoritativeState();
                        }}
                        disabled={refreshing}
                      >
                        <RefreshCw size={13} aria-hidden />
                        {REVOKE_OUTCOME_COPY.actions.refreshState}
                      </button>
                      {canRetryWithOriginalKey ? (
                        <button
                          type="button"
                          className="ghost-button danger"
                          onClick={() => {
                            void handleRetryRevokeWithOriginalKey(op);
                          }}
                          disabled={op.verifying}
                        >
                          {REVOKE_OUTCOME_COPY.actions.retryWithOriginalKey}
                        </button>
                      ) : null}
                    </>
                  ) : null}

                  {op.outcome === "unknown" ? (
                    <>
                      <button
                        type="button"
                        className="secondary-button"
                        onClick={() => {
                          void handleManualVerify(op);
                        }}
                        disabled={op.verifying}
                      >
                        {op.verifying ? (
                          <LoaderCircle size={13} className="spin" aria-hidden />
                        ) : (
                          <RefreshCw size={13} aria-hidden />
                        )}
                        {REVOKE_OUTCOME_COPY.actions.verifyAgain}
                      </button>
                      <button
                        type="button"
                        className="ghost-button danger"
                        onClick={() => {
                          void handleRetryRevokeWithOriginalKey(op);
                        }}
                        disabled={op.verifying}
                      >
                        {REVOKE_OUTCOME_COPY.actions.retryWithOriginalKey}
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Section 1: Family Members */}
      <div className="family-subsection">
        <div className="family-subsection-head">
          <h3>家庭成员账号</h3>
          <span className="panel-note">创建成员不会替换当前站主登录会话</span>
        </div>

        <form className="family-inline-form" onSubmit={handleCreateMember}>
          <input
            type="text"
            className="setting-control"
            value={newUsername}
            onChange={(e) => setNewUsername(e.target.value)}
            placeholder="成员用户名（2–128 字符）"
            aria-label="家庭成员用户名"
            autoComplete="off"
            disabled={creatingMember}
          />
          <input
            type="password"
            className="setting-control"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="初始密码（至少 6 位）"
            aria-label="家庭成员初始密码"
            autoComplete="new-password"
            disabled={creatingMember}
          />
          <button type="submit" className="primary-button" disabled={creatingMember}>
            {creatingMember ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <UserPlus size={14} aria-hidden />
            )}
            创建成员
          </button>
        </form>

        {memberBanner ? (
          <div className={`family-banner tone-${memberBanner.tone}`} role="status">
            {memberBanner.tone === "success" ? (
              <CheckCircle2 size={15} aria-hidden />
            ) : memberBanner.tone === "error" ? (
              <ShieldAlert size={15} aria-hidden />
            ) : (
              <Info size={15} aria-hidden />
            )}
            <span>{memberBanner.text}</span>
          </div>
        ) : null}

        {members.length === 0 ? (
          <p className="panel-note">{FAMILY_PANEL_COPY.emptyMembers}</p>
        ) : (
          <div className="account-admin">
            {members.map((member) => {
              const busy = Boolean(busyMemberIds[member.memberId]);
              return (
                <div key={member.memberId} className="account-admin-row">
                  <div className="account-admin-info">
                    <span className="account-admin-name">{member.username}</span>
                    <span
                      className={`hub-badge ${member.isDisabled ? "tone-red" : "tone-green"}`}
                    >
                      {member.isDisabled ? "已停用" : "正常"}
                    </span>
                    <span className="account-admin-meta">
                      创建于 {member.createdAt.slice(0, 10)}
                    </span>
                  </div>
                  <div className="account-admin-action">
                    <button
                      type="button"
                      className={member.isDisabled ? "secondary-button" : "ghost-button danger"}
                      disabled={busy}
                      onClick={() => {
                        void handleToggleMemberStatus(member);
                      }}
                    >
                      {busy ? (
                        <LoaderCircle size={13} className="spin" aria-hidden />
                      ) : member.isDisabled ? (
                        <ShieldCheck size={13} aria-hidden />
                      ) : (
                        <ShieldBan size={13} aria-hidden />
                      )}
                      {member.isDisabled ? "恢复启用" : "停用账号"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 2: Per-Drive Storage Grants */}
      <div className="family-subsection">
        <div className="family-subsection-head">
          <h3>网盘共享授权</h3>
          <span className="panel-note">每条授权对应 1 条真实网盘绑定，撤销保留成员历史观看进度</span>
        </div>

        {ownerDrives.length === 0 ? (
          <p className="panel-note">{FAMILY_PANEL_COPY.emptyOwnerDrives}</p>
        ) : members.length > 0 ? (
          <div className="family-grant-bar">
            <select
              className="setting-control"
              value={selectedMemberId}
              onChange={(e) => setSelectedMemberId(e.target.value)}
              aria-label="选择家庭成员"
            >
              {members.map((m) => (
                <option key={m.memberId} value={m.memberId}>
                  {m.username}
                  {m.isDisabled ? "（已停用）" : ""}
                </option>
              ))}
            </select>
            <select
              className="setting-control"
              value={selectedStorageId}
              onChange={(e) => setSelectedStorageId(e.target.value)}
              aria-label="选择要共享的网盘"
            >
              {ownerDrives.map((d) => (
                <option key={d.id} value={d.id}>
                  {formatDriveDisplay(d, d.id)}
                  {d.status === "frozen" ? "（掉线）" : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="primary-button"
              disabled={
                !selectedMemberId ||
                !selectedStorageId ||
                grantSubmittingKey !== null ||
                existingGrantForSelection?.grantState === "active"
              }
              onClick={() => {
                void handleGrantStorage({
                  memberId: selectedMemberId,
                  storageId: selectedStorageId,
                  expectedGrantVersion: existingGrantForSelection?.grantVersion ?? null,
                  actionKey: `form:${selectedMemberId}:${selectedStorageId}`,
                });
              }}
            >
              {grantSubmittingKey === `form:${selectedMemberId}:${selectedStorageId}` ? (
                <LoaderCircle size={14} className="spin" aria-hidden />
              ) : (
                <Plus size={14} aria-hidden />
              )}
              {existingGrantForSelection?.grantState === "active"
                ? "已共享"
                : existingGrantForSelection?.grantState === "revoked"
                  ? "恢复共享"
                  : "添加共享"}
            </button>
          </div>
        ) : null}

        {grantBanner ? (
          <div className={`family-banner tone-${grantBanner.tone}`} role="status">
            {grantBanner.tone === "success" ? (
              <CheckCircle2 size={15} aria-hidden />
            ) : grantBanner.tone === "error" ? (
              <ShieldAlert size={15} aria-hidden />
            ) : (
              <AlertTriangle size={15} aria-hidden />
            )}
            <span>{grantBanner.text}</span>
          </div>
        ) : null}

        {grants.length === 0 ? (
          <div className="quiet-state compact">
            <HardDrive size={20} aria-hidden />
            <strong>{FAMILY_PANEL_COPY.emptyGrants}</strong>
            <span>
              {members.length === 0
                ? "请先创建家庭成员，再选择需要共享的网盘。"
                : "选择上方成员与网盘点击「添加共享」即可授权观影。"}
            </span>
          </div>
        ) : (
          <div className="account-admin">
            {grants.map((grant) => {
              const member = memberById.get(grant.memberId);
              const memberName = member?.username ?? grant.memberId;
              const driveLabel = formatDriveDisplay(driveById.get(grant.storageId), grant.storageId);
              const regrantKey = `regrant:${grant.grantId}`;
              return (
                <div key={grant.grantId} className="account-admin-row">
                  <div className="account-admin-info">
                    <span className="account-admin-name">{memberName}</span>
                    <span className="account-admin-meta">→ {driveLabel}</span>
                    <span
                      className={`hub-badge ${
                        grant.grantState === "active" ? "tone-green" : "tone-muted"
                      }`}
                    >
                      {grant.grantState === "active" ? "有效共享" : "已撤销"}
                    </span>
                    <span className="account-admin-meta">v{grant.grantVersion}</span>
                  </div>
                  <div className="account-admin-action">
                    {grant.grantState === "active" ? (
                      <button
                        type="button"
                        className="ghost-button danger"
                        onClick={() =>
                          setPendingRevokeTarget({ grant, memberName, driveLabel })
                        }
                      >
                        撤销共享
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={grantSubmittingKey !== null}
                        onClick={() => {
                          void handleGrantStorage({
                            memberId: grant.memberId,
                            storageId: grant.storageId,
                            expectedGrantVersion: grant.grantVersion,
                            actionKey: regrantKey,
                          });
                        }}
                      >
                        {grantSubmittingKey === regrantKey ? (
                          <LoaderCircle size={13} className="spin" aria-hidden />
                        ) : (
                          <RefreshCw size={13} aria-hidden />
                        )}
                        重新授权
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Revoke Two-Step Confirmation Dialog (PRD F4 exact copy) */}
      <dialog
        ref={dialogRef}
        className="family-dialog"
        aria-labelledby="family-revoke-dialog-title"
        onCancel={(event) => {
          event.preventDefault();
          if (!revokeSubmitting) {
            setPendingRevokeTarget(null);
          }
        }}
      >
        {pendingRevokeTarget ? (
          <div className="family-dialog-panel">
            <h3 id="family-revoke-dialog-title" className="family-dialog-title">
              {REVOKE_CONFIRM_COPY.title(
                pendingRevokeTarget.memberName,
                pendingRevokeTarget.driveLabel,
              )}
            </h3>
            <div className="family-dialog-copy">
              {REVOKE_CONFIRM_COPY.paragraphs.map((paragraph, index) => (
                <p key={index}>{paragraph}</p>
              ))}
            </div>
            <div className="family-dialog-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={revokeSubmitting}
                onClick={() => setPendingRevokeTarget(null)}
              >
                {REVOKE_CONFIRM_COPY.cancelButton}
              </button>
              <button
                type="button"
                className="family-danger-button"
                disabled={revokeSubmitting}
                onClick={() => {
                  void handleConfirmRevoke();
                }}
              >
                {revokeSubmitting ? (
                  <LoaderCircle size={14} className="spin" aria-hidden />
                ) : null}
                {REVOKE_CONFIRM_COPY.confirmButton}
              </button>
            </div>
          </div>
        ) : null}
      </dialog>
    </div>
  );
}
