import { deriveBackend } from "../../src/backend/derive-backend";
import type {
  AdapterBackend,
  TransactionBackend,
} from "../../src/backend/types";

/** Every function member of a backend object, own or inherited. */
function functionMemberNames(target: object): readonly string[] {
  const names = new Set<string>();
  for (
    let level: object | null = target;
    level !== null && level !== Object.prototype;
    level = Reflect.getPrototypeOf(level)
  ) {
    for (const key of Reflect.ownKeys(level)) {
      if (typeof key !== "string") continue;
      if (typeof Reflect.get(target, key) === "function") names.add(key);
    }
  }
  return [...names];
}

/** The default of {@link recordingTransactionTarget}: no call is held. */
function holdNoCall(): Promise<void> | undefined {
  return undefined;
}

/**
 * The transaction target with every function member, and its command port's
 * `execute`, recording its name in `calls` before it runs: each is a
 * statement, or several, on the transaction's session.
 */
function recordingTransactionTarget(
  target: TransactionBackend,
  calls: string[],
  holdCall: (name: string) => Promise<void> | undefined = holdNoCall,
): TransactionBackend {
  const overlay: Record<string, unknown> = {};
  for (const name of functionMemberNames(target)) {
    const member = Reflect.get(target, name) as (
      ...args: readonly unknown[]
    ) => unknown;
    overlay[name] = (...args: readonly unknown[]) => {
      calls.push(name);
      const held = holdCall(name);
      if (held === undefined) return member(...args);
      return held.then(() => member(...args));
    };
  }
  const { commands } = target;
  overlay["commands"] = {
    ...commands,
    execute: (...args: Parameters<typeof commands.execute>) => {
      calls.push("commands.execute");
      return commands.execute(...args);
    },
  };
  // Every wrapped row write and held read delegates unchanged after the barrier.
  return deriveBackend(target, {
    ...(overlay as Partial<TransactionBackend>),
    capabilities: target.capabilities,
  });
}

/**
 * `backend` with every transaction it opens handing its callback a
 * {@link recordingTransactionTarget}, and every caller transaction it adopts
 * bound through one, so a test can count the statements a call inside a
 * store transaction or an adopted binding issued.
 *
 * `park(member, occurrence)` holds the `occurrence`-th call of `member`
 * from then on, before it reaches the database, until `release()`;
 * `reached` resolves once that call is held. A call parked so stops its
 * caller between two statements, so a test can start another call while the
 * first is provably mid-way.
 */
export function recordTransactionCalls<T>(
  backend: AdapterBackend<T>,
): Readonly<{
  backend: AdapterBackend<T>;
  calls: string[];
  park: (
    member: string,
    occurrence?: number,
  ) => Readonly<{ reached: Promise<void>; release: () => void }>;
}> {
  const calls: string[] = [];
  const parking: {
    current?:
      | {
          member: string;
          remaining: number;
          reached: () => void;
          gate: Promise<void>;
        }
      | undefined;
  } = {};
  const holdCall = (name: string): Promise<void> | undefined => {
    const armed = parking.current;
    if (armed?.member !== name) return undefined;
    armed.remaining -= 1;
    if (armed.remaining > 0) return undefined;
    parking.current = undefined;
    armed.reached();
    return armed.gate;
  };
  return {
    calls,
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction(
          (target) => fn(recordingTransactionTarget(target, calls, holdCall)),
          options,
        ),
      adoptTransaction: (native) =>
        recordingTransactionTarget(
          backend.adoptTransaction(native),
          calls,
          holdCall,
        ),
    }),
    park: (member, occurrence = 1) => {
      const signals: { reached?: () => void; release?: () => void } = {};
      const reached = new Promise<void>((resolve) => {
        signals.reached = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        signals.release = resolve;
      });
      parking.current = {
        member,
        remaining: occurrence,
        reached: () => signals.reached?.(),
        gate,
      };
      return { reached, release: () => signals.release?.() };
    },
  };
}
