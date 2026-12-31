import { DurableObject } from "cloudflare:workers";

export class BloodCsrDO extends DurableObject {
  async ping(): Promise<string> {
    return "ok";
  }
}

export default {
  fetch(): Response {
    return new Response("typegraph blood-csr do-sqlite test worker");
  },
};
