/**
 * A claim issued BEFORE the row it gates leaves zero net effect when that row
 * never lands (I6).
 *
 * Inverting the pre-insert group is what makes the claim a fence at all — a
 * reservation written after the row it is supposed to refuse cannot refuse
 * anything — but it also creates the failure mode the inversion has to pay for:
 * the reservation is taken, and then the write it was taken for does not
 * happen. Whoever catches that failure and carries on (interchange import, a
 * caller-managed transaction) must not be left with a key reserved for a row
 * that does not exist. Nothing else would ever release it: the lifecycle
 * release is driven by a node, and there is no node.
 *
 * Inside a transaction the reservation is not given back by a compensating
 * write: the failure follows the claim, so it dooms the transaction, and the
 * rollback removes the claim with everything else the transaction wrote. The
 * injected INSERT failure carries no proof of what reached the database
 * either. Only a backend with no transaction gives the claim back.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStore,
  defineGraph,
  defineNode,
  subClassOf,
  UniquenessError,
  ValidationError,
} from "../../../src";
import {
  deriveBackend,
  projectGraphBackend,
} from "../../../src/backend/derive-backend";
import { type GraphBackend } from "../../../src/backend/types";
import { ENTITY_ALREADY_EXISTS_CODE } from "../../../src/errors-entry";
import * as idUtilities from "../../../src/utils/id";
import { type IntegrationTestContext } from "./test-context";

const COMPENSATION_EMAIL_UNIQUE = {
  name: "compensation_email",
  fields: ["email"],
  scope: "kindWithSubClasses",
  collation: "binary",
} as const;

const CompWorker = defineNode("CompWorker", {
  schema: z.object({ email: z.string() }),
});
const CompEmployee = defineNode("CompEmployee", {
  schema: z.object({ email: z.string() }),
});
const CompContractor = defineNode("CompContractor", {
  schema: z.object({ email: z.string() }),
});

const compensationGraph = defineGraph({
  id: "constraint_claim_compensation",
  nodes: {
    CompWorker: { type: CompWorker, unique: [COMPENSATION_EMAIL_UNIQUE] },
    CompEmployee: { type: CompEmployee, unique: [COMPENSATION_EMAIL_UNIQUE] },
    CompContractor: {
      type: CompContractor,
      unique: [COMPENSATION_EMAIL_UNIQUE],
    },
  },
  edges: {},
  ontology: [
    subClassOf(CompEmployee, CompWorker),
    subClassOf(CompContractor, CompWorker),
  ],
});

const DOOMED_ID = "compensation-victim";
const INSERT_FAILURE = new Error("injected node insert failure");

/**
 * The same backend whose node insert fails for ONE id — the gated write of the
 * claim seam, refusing after the reservation was taken and before the row
 * exists.
 */
function failingInsertNode(
  insert: GraphBackend["insertNode"],
): GraphBackend["insertNode"] {
  return async (params) => {
    if (params.id === DOOMED_ID) throw INSERT_FAILURE;
    return insert(params);
  };
}

function backendFailingOneInsert(
  backend: GraphBackend,
  onCompensated?: () => void,
): GraphBackend {
  // Over a PROJECTION, not over the store's own backend object: that one is
  // frozen, and a decoration Proxy cannot shadow a non-configurable member.
  // `projectGraphBackend` is the audited way to get an unfrozen copy.
  return deriveBackend(projectGraphBackend(backend), {
    capabilities: {
      ...backend.capabilities,
      atomicNodeInsertClaims: false,
    },
    insertNode: failingInsertNode((params) => backend.insertNode(params)),
    transaction: (run, options) =>
      backend.transaction(
        (target) =>
          run(
            deriveBackend(target, {
              capabilities: {
                ...target.capabilities,
                atomicNodeInsertClaims: false,
              },
              insertNode: failingInsertNode((params) =>
                target.insertNode(params),
              ),
              async deleteUnique(params) {
                await target.deleteUnique(params);
                if (params.nodeId === DOOMED_ID) onCompensated?.();
              },
            }),
          ),
        options,
      ),
  });
}

export function registerClaimCompensationIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a pre-insert claim is given back when its row does not land", () => {
    for (const method of ["bulkCreate", "bulkInsert"] as const) {
      it(`${method} preserves a generated ID collision across backends`, async () => {
        const store = await context.createStore(compensationGraph);
        await store.nodes.CompEmployee.create(
          { email: "original@compensation.example" },
          { id: "generated-collision" },
        );
        const portableStore = createStore(
          compensationGraph,
          backendFailingOneInsert(store.backend),
        );
        const generatedId = vi
          .spyOn(idUtilities, "generateId")
          .mockReturnValue("generated-collision");
        try {
          for (const candidateStore of [store, portableStore]) {
            const failure = await candidateStore.nodes.CompEmployee[method]([
              { props: { email: "new@compensation.example" } },
            ]).catch((error: unknown) => error);
            expect(failure).toBeInstanceOf(ValidationError);
            if (!(failure instanceof ValidationError)) continue;
            expect(failure.details.issues).toContainEqual(
              expect.objectContaining({
                path: "id",
                code: ENTITY_ALREADY_EXISTS_CODE,
              }),
            );
          }
        } finally {
          generatedId.mockRestore();
        }
      });
    }

    it("reports the first batch member's unique conflict before a later ID collision", async () => {
      const store = await context.createStore(compensationGraph);
      await store.nodes.CompEmployee.create(
        { email: "occupied@compensation.example" },
        { id: "occupied-id" },
      );
      const generatedId = vi
        .spyOn(idUtilities, "generateId")
        .mockReturnValueOnce("fresh-but-conflicting")
        .mockReturnValueOnce("occupied-id");
      try {
        await expect(
          store.nodes.CompEmployee.bulkCreate([
            { props: { email: "occupied@compensation.example" } },
            { props: { email: "fresh@compensation.example" } },
          ]),
        ).rejects.toBeInstanceOf(UniquenessError);
      } finally {
        generatedId.mockRestore();
      }
    });

    it("rejects a managed transaction after a caught generated-ID collision", async () => {
      const store = await context.createStore(compensationGraph);
      await store.nodes.CompEmployee.create(
        { email: "original@compensation.example" },
        { id: "generated-collision" },
      );
      const portableStore = createStore(
        compensationGraph,
        backendFailingOneInsert(store.backend),
      );
      const generatedId = vi
        .spyOn(idUtilities, "generateId")
        .mockReturnValue("generated-collision");
      try {
        const outcome = await portableStore
          .transaction(async (tx) => {
            await tx.nodes.CompEmployee.create(
              { email: "earlier@compensation.example" },
              { id: "earlier-write" },
            );
            await expect(
              tx.nodes.CompEmployee.bulkCreate([
                { props: { email: "new@compensation.example" } },
              ]),
            ).rejects.toBeInstanceOf(ValidationError);
          })
          .then(
            () => ({ kind: "committed" as const }),
            (error: unknown) => ({ kind: "aborted" as const, error }),
          );
        // The batch claimed its key before its insert collided, so the
        // refusal follows an effect and dooms the transaction on every engine.
        expect(outcome).toMatchObject({
          kind: "aborted",
          error: { code: "TRANSACTION_DOOMED" },
        });
        expect(
          await store.nodes.CompEmployee.getById("earlier-write" as never),
        ).toBeUndefined();
      } finally {
        generatedId.mockRestore();
      }
    });

    it("rolls the reservation back and refuses continuation after an unproved insert rejection", async () => {
      const store = await context.createStore(compensationGraph);
      let compensated = false;
      const doomedStore = createStore(
        compensationGraph,
        backendFailingOneInsert(store.backend, () => {
          compensated = true;
        }),
      );

      await expect(
        doomedStore.transaction(async (tx) => {
          await expect(
            tx.nodes.CompEmployee.create(
              { email: "shared@compensation.example" },
              { id: DOOMED_ID },
            ),
          ).rejects.toBe(INSERT_FAILURE);

          expect(compensated).toBe(false);
          await expect(
            tx.nodes.CompContractor.create(
              { email: "shared@compensation.example" },
              { id: "compensation-survivor" },
            ),
          ).rejects.toMatchObject({
            code: "TRANSACTION_DOOMED",
            cause: INSERT_FAILURE,
          });
        }),
      ).rejects.toMatchObject({
        code: "TRANSACTION_DOOMED",
        cause: INSERT_FAILURE,
      });

      const survivor = await store.nodes.CompContractor.create(
        { email: "shared@compensation.example" },
        { id: "compensation-survivor" },
      );
      expect(survivor.id).toBe("compensation-survivor");
      const contractors = await store.nodes.CompContractor.find();
      expect(contractors.map((node) => node.email)).toEqual([
        "shared@compensation.example",
      ]);
      expect(await store.nodes.CompEmployee.find()).toEqual([]);
    });
  });
}
