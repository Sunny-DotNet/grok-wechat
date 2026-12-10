import { DurableObject } from "cloudflare:workers";

import { OauthService, type SqlDb } from "./service.ts";
import { signAccessToken } from "./tokens.ts";

/** Shared OAuth records (clients, codes, refresh-token hashes). WeChat sessions are not stored here. */
export class OauthDirectory extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.#service().ensureSchema();
    });
  }

  async registerClient(input: Parameters<OauthService["registerClient"]>[0]) {
    return this.#service().registerClient(input);
  }

  async beginAuthorize(input: Parameters<OauthService["beginAuthorize"]>[0]) {
    return this.#service().beginAuthorize(input);
  }

  async completeAuthorize(input: Parameters<OauthService["completeAuthorize"]>[0]) {
    return this.#service().completeAuthorize(input);
  }

  async exchangeCode(input: Parameters<OauthService["exchangeCode"]>[0]) {
    return this.#service().exchangeCode(input);
  }

  async refresh(input: Parameters<OauthService["refresh"]>[0]) {
    return this.#service().refresh(input);
  }

  #service(): OauthService {
    const db: SqlDb = {
      query: (sql, ...bindings) => this.ctx.storage.sql.exec(sql, ...bindings).toArray() as Array<Record<string, unknown>>,
    };
    return new OauthService(db, signAccessToken);
  }
}
