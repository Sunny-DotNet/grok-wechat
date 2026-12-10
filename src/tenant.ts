import type { WechatSession } from "./session.ts";

const INSTALLER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isInstallerId(value: string): boolean {
  return INSTALLER_ID.test(value);
}

/** Durable Object name for one installer's WeChat channel. Never a shared name. */
export function durableObjectName(installerId: string): string {
  if (!isInstallerId(installerId)) throw new Error("Invalid installer id");
  return `installer:${installerId.toLowerCase()}`;
}

export function sessionStub(env: Env, installerId: string): DurableObjectStub<WechatSession> {
  const name = durableObjectName(installerId);
  return env.WECHAT_SESSION.get(env.WECHAT_SESSION.idFromName(name));
}
