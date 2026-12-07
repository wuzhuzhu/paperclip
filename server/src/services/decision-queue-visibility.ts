import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  approvals,
  budgetIncidents,
  decisions,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  joinRequests,
} from "@paperclipai/db";
import type { AttentionSourceKind } from "@paperclipai/shared";
import {
  READ_DECISION_CONCURRENCY,
  authorizationService,
  type AuthorizationActor,
  type AuthorizationResource,
} from "./authorization.js";

export type DecisionSourceReference = {
  sourceKind: AttentionSourceKind;
  sourceId: string;
};

type IssueAuthorizationResource = Extract<AuthorizationResource, { type: "issue" }>;
type CompanyAuthorizationResource = Extract<AuthorizationResource, { type: "company" }>;
type BatchReadResource = IssueAuthorizationResource | CompanyAuthorizationResource;

type SourceResolution =
  | { kind: "denied" }
  | { kind: "allowed" }
  | { kind: "company_board_only" }
  | { kind: "agent"; agentId: string }
  | { kind: "issues"; issueIds: string[] };

const BATCH_CHUNK_SIZE = 500;
const UUID_HEX_PATTERN = /^[0-9a-f]{32}$/i;

function canonicalUuid(value: string): string | null {
  const trimmed = value.trim();
  const hasLeftBrace = trimmed.startsWith("{");
  const hasRightBrace = trimmed.endsWith("}");
  if (hasLeftBrace !== hasRightBrace) return null;
  const unwrapped = hasLeftBrace ? trimmed.slice(1, -1) : trimmed;
  const hex = unwrapped.replaceAll("-", "").toLowerCase();
  if (!UUID_HEX_PATTERN.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function chunkValues<T>(values: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < values.length; offset += BATCH_CHUNK_SIZE) {
    chunks.push(values.slice(offset, offset + BATCH_CHUNK_SIZE));
  }
  return chunks;
}

function sourceCacheKey(sourceKind: AttentionSourceKind, sourceId: string): string {
  return `${sourceKind}\0${sourceId}`;
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (!failed && nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          results[index] = await mapper(items[index]!);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  return results;
}

function resolveOptionalIssueLink(rawIssueId: string | null): {
  resolution: SourceResolution;
  issueIdToLoad: string | null;
} {
  if (!rawIssueId) {
    return { resolution: { kind: "company_board_only" }, issueIdToLoad: null };
  }
  const normalized = canonicalUuid(rawIssueId);
  if (!normalized) {
    return { resolution: { kind: "denied" }, issueIdToLoad: null };
  }
  return {
    resolution: { kind: "issues", issueIds: [normalized] },
    issueIdToLoad: normalized,
  };
}

export async function canReadDecisionSources(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  sources: readonly DecisionSourceReference[],
): Promise<boolean[]> {
  if (sources.length === 0) return [];

  const uniqueRefs = new Map<
    string,
    { sourceKind: AttentionSourceKind; uuid: string | null }
  >();
  const uuidsByKind = new Map<AttentionSourceKind, Set<string>>();

  for (const source of sources) {
    const key = sourceCacheKey(source.sourceKind, source.sourceId);
    if (uniqueRefs.has(key)) continue;
    const uuid = canonicalUuid(source.sourceId);
    uniqueRefs.set(key, { sourceKind: source.sourceKind, uuid });
    if (!uuid) continue;
    let bucket = uuidsByKind.get(source.sourceKind);
    if (!bucket) {
      bucket = new Set<string>();
      uuidsByKind.set(source.sourceKind, bucket);
    }
    bucket.add(uuid);
  }

  const resolutionsByKindAndUuid = new Map<string, SourceResolution>();
  const issueIdsToLoad = new Set<string>();

  for (const kind of ["productivity_review", "blocker_attention", "review"] as const) {
    const ids = uuidsByKind.get(kind);
    if (!ids) continue;
    for (const id of ids) {
      issueIdsToLoad.add(id);
      resolutionsByKindAndUuid.set(sourceCacheKey(kind, id), {
        kind: "issues",
        issueIds: [id],
      });
    }
  }

  const approvalIds = [...(uuidsByKind.get("approval") ?? [])];
  if (approvalIds.length > 0) {
    const linkedByApproval = new Map<string, Set<string>>();
    for (const chunk of chunkValues(approvalIds)) {
      const rows = await db
        .select({ id: approvals.id, issueId: issueApprovals.issueId })
        .from(approvals)
        .leftJoin(
          issueApprovals,
          and(
            eq(issueApprovals.companyId, companyId),
            eq(issueApprovals.approvalId, approvals.id),
          ),
        )
        .where(and(eq(approvals.companyId, companyId), inArray(approvals.id, chunk)));
      for (const row of rows) {
        let linked = linkedByApproval.get(row.id);
        if (!linked) {
          linked = new Set<string>();
          linkedByApproval.set(row.id, linked);
        }
        if (row.issueId) {
          linked.add(row.issueId);
          issueIdsToLoad.add(row.issueId);
        }
      }
    }
    for (const [approvalId, linked] of linkedByApproval) {
      resolutionsByKindAndUuid.set(
        sourceCacheKey("approval", approvalId),
        linked.size > 0
          ? { kind: "issues", issueIds: [...linked] }
          : { kind: "company_board_only" },
      );
    }
  }

  const decisionIds = [...(uuidsByKind.get("decision") ?? [])];
  for (const chunk of chunkValues(decisionIds)) {
    const rows = await db
      .select({ id: decisions.id, issueId: decisions.originIssueId })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), inArray(decisions.id, chunk)));
    for (const row of rows) {
      const resolved = resolveOptionalIssueLink(row.issueId);
      if (resolved.issueIdToLoad) issueIdsToLoad.add(resolved.issueIdToLoad);
      resolutionsByKindAndUuid.set(sourceCacheKey("decision", row.id), resolved.resolution);
    }
  }

  const interactionIds = [...(uuidsByKind.get("issue_thread_interaction") ?? [])];
  for (const chunk of chunkValues(interactionIds)) {
    const rows = await db
      .select({
        id: issueThreadInteractions.id,
        issueId: issueThreadInteractions.issueId,
      })
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          inArray(issueThreadInteractions.id, chunk),
        ),
      );
    for (const row of rows) {
      const resolved = resolveOptionalIssueLink(row.issueId);
      if (resolved.issueIdToLoad) issueIdsToLoad.add(resolved.issueIdToLoad);
      resolutionsByKindAndUuid.set(
        sourceCacheKey("issue_thread_interaction", row.id),
        resolved.resolution,
      );
    }
  }

  const recoveryIds = [...(uuidsByKind.get("recovery_action") ?? [])];
  for (const chunk of chunkValues(recoveryIds)) {
    const rows = await db
      .select({
        id: issueRecoveryActions.id,
        issueId: issueRecoveryActions.sourceIssueId,
      })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.id, chunk),
        ),
      );
    for (const row of rows) {
      const resolved = resolveOptionalIssueLink(row.issueId);
      if (resolved.issueIdToLoad) issueIdsToLoad.add(resolved.issueIdToLoad);
      resolutionsByKindAndUuid.set(
        sourceCacheKey("recovery_action", row.id),
        resolved.resolution,
      );
    }
  }

  const failedRunIds = [...(uuidsByKind.get("failed_run") ?? [])];
  for (const chunk of chunkValues(failedRunIds)) {
    const rows = await db
      .select({
        id: heartbeatRuns.id,
        agentId: heartbeatRuns.agentId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.id, chunk),
        ),
      );
    for (const row of rows) {
      const snapshot =
        row.contextSnapshot && typeof row.contextSnapshot === "object"
          ? (row.contextSnapshot as Record<string, unknown>)
          : {};
      const rawIssueId =
        typeof snapshot.issueId === "string"
          ? snapshot.issueId
          : typeof snapshot.taskId === "string"
            ? snapshot.taskId
            : null;
      if (rawIssueId) {
        const resolved = resolveOptionalIssueLink(rawIssueId);
        if (resolved.issueIdToLoad) issueIdsToLoad.add(resolved.issueIdToLoad);
        resolutionsByKindAndUuid.set(
          sourceCacheKey("failed_run", row.id),
          resolved.resolution,
        );
      } else if (actor.type === "agent") {
        resolutionsByKindAndUuid.set(
          sourceCacheKey("failed_run", row.id),
          row.agentId && row.agentId === actor.agentId
            ? { kind: "allowed" }
            : { kind: "denied" },
        );
      } else {
        resolutionsByKindAndUuid.set(sourceCacheKey("failed_run", row.id), {
          kind: "company_board_only",
        });
      }
    }
  }

  const alertAgentIds = [...(uuidsByKind.get("agent_error_alert") ?? [])];
  for (const chunk of chunkValues(alertAgentIds)) {
    const rows = await db
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, chunk)));
    for (const row of rows) {
      resolutionsByKindAndUuid.set(sourceCacheKey("agent_error_alert", row.id), {
        kind: "agent",
        agentId: row.id,
      });
    }
  }

  if (actor.type === "board") {
    const joinRequestIds = [...(uuidsByKind.get("join_request") ?? [])];
    for (const chunk of chunkValues(joinRequestIds)) {
      const rows = await db
        .select({ id: joinRequests.id })
        .from(joinRequests)
        .where(
          and(eq(joinRequests.companyId, companyId), inArray(joinRequests.id, chunk)),
        );
      for (const row of rows) {
        resolutionsByKindAndUuid.set(sourceCacheKey("join_request", row.id), {
          kind: "company_board_only",
        });
      }
    }

    const budgetIncidentIds = [...(uuidsByKind.get("budget_alert") ?? [])];
    for (const chunk of chunkValues(budgetIncidentIds)) {
      const rows = await db
        .select({ id: budgetIncidents.id })
        .from(budgetIncidents)
        .where(
          and(
            eq(budgetIncidents.companyId, companyId),
            inArray(budgetIncidents.id, chunk),
          ),
        );
      for (const row of rows) {
        resolutionsByKindAndUuid.set(sourceCacheKey("budget_alert", row.id), {
          kind: "company_board_only",
        });
      }
    }
  }

  const issueResources = new Map<string, IssueAuthorizationResource>();
  for (const chunk of chunkValues([...issueIdsToLoad])) {
    const rows = await db
      .select({
        issueId: issues.id,
        companyId: issues.companyId,
        projectId: issues.projectId,
        parentIssueId: issues.parentId,
        assigneeAgentId: issues.assigneeAgentId,
        assigneeUserId: issues.assigneeUserId,
        originKind: issues.originKind,
        originId: issues.originId,
        status: issues.status,
      })
      .from(issues)
      .where(
        and(
          eq(issues.companyId, companyId),
          inArray(issues.id, chunk),
          isNull(issues.hiddenAt),
        ),
      );
    for (const row of rows) {
      issueResources.set(row.issueId, { type: "issue", ...row });
    }
  }

  const neededIssueResources = new Map<string, IssueAuthorizationResource>();
  const neededAgentIds = new Set<string>();
  let needsCompanyScope = false;

  for (const resolution of resolutionsByKindAndUuid.values()) {
    if (resolution.kind === "issues") {
      if (resolution.issueIds.every((id) => issueResources.has(id))) {
        for (const id of resolution.issueIds) {
          neededIssueResources.set(id, issueResources.get(id)!);
        }
      }
    } else if (resolution.kind === "agent") {
      neededAgentIds.add(resolution.agentId);
    } else if (resolution.kind === "company_board_only" && actor.type === "board") {
      needsCompanyScope = true;
    }
  }

  const authz = authorizationService(db);
  const issueAllowed = new Map<string, boolean>();
  let companyScopeAllowed = false;

  const batchResources: BatchReadResource[] = [...neededIssueResources.values()];
  if (needsCompanyScope) {
    batchResources.push({ type: "company", companyId });
  }

  if (batchResources.length > 0) {
    const decisions =
      typeof authz.decideReads === "function"
        ? await authz.decideReads(actor, batchResources)
        : await Promise.all(
            batchResources.map((resource) =>
              authz.decide({
                actor,
                action: resource.type === "issue" ? "issue:read" : "company_scope:read",
                resource,
              }),
            ),
          );
    for (let index = 0; index < batchResources.length; index += 1) {
      const resource = batchResources[index]!;
      const allowed = Boolean(decisions[index]?.allowed);
      if (resource.type === "issue" && resource.issueId) {
        issueAllowed.set(resource.issueId, allowed);
      } else if (resource.type === "company") {
        companyScopeAllowed = allowed;
      }
    }
  }

  const agentAllowed = new Map<string, boolean>();
  if (neededAgentIds.size > 0) {
    const agentList = [...neededAgentIds];
    const decisions = await mapBounded(
      agentList,
      READ_DECISION_CONCURRENCY,
      (agentId) =>
        authz.decide({
          actor,
          action: "agent:read",
          resource: { type: "agent", companyId, agentId },
        }),
    );
    for (let index = 0; index < agentList.length; index += 1) {
      agentAllowed.set(agentList[index]!, Boolean(decisions[index]?.allowed));
    }
  }

  const allowedBySourceKey = new Map<string, boolean>();
  for (const [key, ref] of uniqueRefs) {
    if (!ref.uuid) {
      allowedBySourceKey.set(key, false);
      continue;
    }
    const resolution = resolutionsByKindAndUuid.get(
      sourceCacheKey(ref.sourceKind, ref.uuid),
    );
    if (!resolution || resolution.kind === "denied") {
      allowedBySourceKey.set(key, false);
    } else if (resolution.kind === "allowed") {
      allowedBySourceKey.set(key, true);
    } else if (resolution.kind === "company_board_only") {
      allowedBySourceKey.set(key, actor.type === "board" && companyScopeAllowed);
    } else if (resolution.kind === "agent") {
      allowedBySourceKey.set(key, Boolean(agentAllowed.get(resolution.agentId)));
    } else {
      allowedBySourceKey.set(
        key,
        resolution.issueIds.every((id) => Boolean(issueAllowed.get(id))),
      );
    }
  }

  return sources.map((source) =>
    Boolean(allowedBySourceKey.get(sourceCacheKey(source.sourceKind, source.sourceId))),
  );
}

export async function canReadDecisionSource(
  db: Db,
  actor: AuthorizationActor,
  companyId: string,
  sourceKind: AttentionSourceKind,
  sourceId: string,
): Promise<boolean> {
  const [allowed] = await canReadDecisionSources(db, actor, companyId, [
    { sourceKind, sourceId },
  ]);
  return Boolean(allowed);
}
