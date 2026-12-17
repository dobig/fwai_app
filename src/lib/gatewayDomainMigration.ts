import { GATEWAY_PROVIDER_ID } from "@/config/constants";
import { providersApi } from "@/lib/api";
import {
  gatewayOAuthAccessToken,
  getGatewayBaseURL,
  replaceRenamedGatewayOrigins,
} from "@/lib/api/llm-gateway";
import { FORWARDABLE_APPS } from "@/lib/apps";
import type { Provider } from "@/types";

type GatewayProvidersApi = Pick<
  typeof providersApi,
  | "getAll"
  | "update"
  | "isForwarding"
  | "forwardingGatewayBaseUrl"
  | "refreshForwardingCredentials"
>;

/** 网关条目里的旧网关地址换成新地址；没有旧地址时返回 null。 */
export function retargetGatewayEntry(entry: Provider): Provider | null {
  const before = JSON.stringify(entry);
  const after = replaceRenamedGatewayOrigins(before);
  return after === before ? null : (JSON.parse(after) as Provider);
}

/**
 * 网关换了域名以后，老版本写下的旧地址还留在网关条目和转发备份里（启动时备份
 * 会被重新钉到 CLI 配置上）。token 不过期时走不到「刷新 → 同步条目」那条路，
 * 所以每次启动补一次。只改地址，其余内容不动。
 */
export async function migrateGatewayDomain(
  api: GatewayProvidersApi = providersApi,
): Promise<void> {
  const base = getGatewayBaseURL();
  const token = gatewayOAuthAccessToken();
  for (const app of FORWARDABLE_APPS) {
    try {
      if (await api.isForwarding(app)) {
        // 转发期间 update 是整文件写，只能走只改 endpoint + key 的窄路径。
        const pinned = await api.forwardingGatewayBaseUrl(app);
        if (token && pinned !== base) {
          await api.refreshForwardingCredentials(app, token, base);
        }
        continue;
      }
      const entry = (await api.getAll(app))[GATEWAY_PROVIDER_ID];
      const retargeted = entry ? retargetGatewayEntry(entry) : null;
      if (retargeted) await api.update(retargeted, app);
    } catch {
      // Best-effort: the next launch tries again.
    }
  }
}

let started: Promise<void> | null = null;

/** 一次启动只跑一遍；面板在简洁和高级模式下各挂一次。 */
export function migrateGatewayDomainOnce(): Promise<void> {
  started ??= migrateGatewayDomain();
  return started;
}
