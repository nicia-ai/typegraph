import { DurableObject } from "cloudflare:workers";

export class SemanticCsrDO extends DurableObject {
  async ping(): Promise<string> {
    return "ok";
  }
}

export default {
  fetch(): Response {
    return new Response("typegraph csr do-sqlite test worker");
  },
};
