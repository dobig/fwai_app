import type {
  GatewayAllowanceSource,
  GatewayOrganization,
  GatewayOrgProject,
  GatewayProjectWindow,
  GatewaySubscriptionStatus,
} from "@/lib/api/llm-gateway";

// 组织成员的两份额度（llm_gateway#858）：组织（当前项目分的）和个人（自己买
// 的套餐、加量包），成员选扣哪一份。
//
// 这里的函数都以 GET /v1/me/organization 为准：选择、实际生效的来源、组织
// 额度为什么用不了、个人额度的用量，那里都有。老网关一个都不返回，这时
// 一律退回「只有组织额度」—— 界面和加双来源之前一模一样，没有切换入口。

export function currentOrgProject(
  org: GatewayOrganization,
): GatewayOrgProject | null {
  return org.projects.find((p) => p.id === org.current_project_id) ?? null;
}

// 网关支不支持双来源。老网关下组织成员只有组织额度。
export function hasDualSource(org: GatewayOrganization): boolean {
  return (
    org.personal != null ||
    org.current_source != null ||
    org.effective_source != null
  );
}

// 成员自己选的来源。
export function currentSource(
  org: GatewayOrganization,
): GatewayAllowanceSource {
  return org.current_source === "personal" ? "personal" : "organization";
}

// 下一个请求实际扣哪一份。服务端没给时按它的规则推：选了个人，或者组织额度
// 不可用，就是个人。
export function effectiveSource(
  org: GatewayOrganization,
): GatewayAllowanceSource {
  if (org.effective_source === "personal") return "personal";
  if (org.effective_source === "organization") return "organization";
  if (!hasDualSource(org)) return "organization";
  return currentSource(org) === "personal" || org.organization_unavailable
    ? "personal"
    : "organization";
}

// 组织额度不可用的原因，给人看的说法。不认识的原因返回 null，调用方就不写
// 括号 —— 「组织额度暂不可用（pool_lapsed）」对用户没有意义。
export function organizationUnavailableText(
  reason: string | null | undefined,
): string | null {
  switch (reason) {
    case "organization_disabled":
      return "组织已停用";
    case "member_disabled":
      return "你在组织里的账号已停用";
    case "no_project":
      return "还没有加入项目";
    case "pool_lapsed":
      return "组织的额度已到期";
    case "no_allocation":
      return "当前项目没有给你分配额度";
    default:
      return null;
  }
}

// 有没有能用的个人额度。/v1/me/organization 的 personal 优先；没有就看
// /v1/subscription 里的 personal。都没有（老网关）当没有。
export function personalHasAllowance(
  org: GatewayOrganization,
  subscription?: GatewaySubscriptionStatus | null,
): boolean {
  if (org.personal) return org.personal.has_allowance;
  return Boolean(subscription?.personal?.active);
}

// 组织额度此刻能不能用：服务端没说不可用，而且当前项目给这个人分了额度。
export function organizationUsable(org: GatewayOrganization): boolean {
  if (org.organization_unavailable) return false;
  return Boolean(currentOrgProject(org)?.has_allowance);
}

// 这个窗口用满了没有：用满就是网关回 block_exceeded / week_exceeded，直到
// resets_at。网关给了 exhausted 就以它为准；老网关没有这个字段，退回看百分比。
export function windowExhausted(
  w: GatewayProjectWindow | null | undefined,
): boolean {
  if (!w) return false;
  if (typeof w.exhausted === "boolean") return w.exhausted;
  return (w.used_percent ?? 0) >= 100;
}

// 当前项目哪几个窗口用满了（「5 小时」「本周」）。组织额度用满时网关不会自动
// 换到个人额度，要成员自己切。app 收不到 CLI 那边的错误码，只能看组织信息。
export function exhaustedWindows(project: GatewayOrgProject | null): string[] {
  if (!project?.has_allowance) return [];
  const out: string[] = [];
  if (windowExhausted(project.five_hour)) out.push("5 小时");
  if (windowExhausted(project.week)) out.push("本周");
  return out;
}

// 账号屏上关于额度来源的那条提示带的按钮：
//   switch_personal  切换到个人额度
//   switch_org       切回组织额度
//   buy              购买套餐
//   projects         切换项目
export type AllowanceAction =
  | "switch_personal"
  | "switch_org"
  | "buy"
  | "projects";

export interface AllowanceNotice {
  kind: "fallback" | "org_exhausted" | "personal_missing";
  text: string;
  actions: AllowanceAction[];
}

// 该显示哪条提示。没什么要说的（或老网关）返回 null。
export function allowanceNotice(
  org: GatewayOrganization,
  subscription?: GatewaySubscriptionStatus | null,
): AllowanceNotice | null {
  if (!hasDualSource(org)) return null;
  const current = currentSource(org);
  const effective = effectiveSource(org);
  const personal = personalHasAllowance(org, subscription);
  const project = currentOrgProject(org);
  // 换一个有额度的项目能不能解决：只有原因是「没项目 / 项目没分额度」时才行。
  const projectFixable =
    (org.organization_unavailable === "no_allocation" ||
      org.organization_unavailable === "no_project") &&
    org.projects.some(
      (p) => p.has_allowance && p.id !== org.current_project_id,
    );

  // 选的是组织，网关却在扣个人的：组织额度暂时用不了。
  if (current === "organization" && effective === "personal") {
    const reason = organizationUnavailableText(org.organization_unavailable);
    const head = reason ? `组织额度暂不可用（${reason}）` : "组织额度暂不可用";
    if (personal) {
      return {
        kind: "fallback",
        text: `${head}，正在使用个人套餐`,
        actions: projectFixable ? ["projects"] : [],
      };
    }
    return {
      kind: "fallback",
      text: `${head}，也没有可用的个人套餐`,
      actions: projectFixable ? ["projects", "buy"] : ["buy"],
    };
  }

  // 选了个人却没有个人套餐：请求会被拒（subscription_required）。
  if (current === "personal" && !personal) {
    const orgOk = organizationUsable(org);
    return {
      kind: "personal_missing",
      text: orgOk
        ? "你选了个人额度，但还没有个人套餐。可以切回组织额度，或购买套餐。"
        : "你选了个人额度，但还没有个人套餐，请先购买套餐。",
      actions: orgOk ? ["switch_org", "buy"] : ["buy"],
    };
  }

  // 扣的是组织额度，而且用满了。
  if (effective === "organization") {
    const windows = exhaustedWindows(project);
    if (windows.length > 0 && project) {
      const head = `「${project.name}」的${windows.join("和")}额度已用完`;
      return {
        kind: "org_exhausted",
        text: personal
          ? `${head}，可以切换到个人额度继续使用。`
          : `${head}，可以购买个人套餐继续使用。`,
        actions: personal ? ["switch_personal"] : ["buy"],
      };
    }
  }
  return null;
}
