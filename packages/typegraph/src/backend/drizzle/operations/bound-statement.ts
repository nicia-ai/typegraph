import { SQL, type SQLWrapper } from "drizzle-orm";

import { CACHED_DISPATCH_SQL_TEXT, leadingSqlText } from "../execution/types";

type DrizzleQuery = ReturnType<SQL["toQuery"]>;

export type StatementCompiler = (query: SQL) => Readonly<{
  sql: string;
  params: readonly unknown[];
  typings?: DrizzleQuery["typings"];
}>;

/** The SQL text one statement shape compiles to, shared by all of its calls. */
export type StatementText = Readonly<{
  sql: string;
  typings?: DrizzleQuery["typings"];
}>;

/** Direct compilation uses the cached text; composition asks the builder for SQL. */
export class BoundStatementSql extends SQL {
  constructor(
    text: StatementText,
    bindParameters: () => unknown[],
    buildBound: () => SQL,
    isTextCurrent?: () => boolean,
  ) {
    super([]);
    this.queryChunks.push(lazyBoundQuery(buildBound));
    this.text = text;
    this.bindParameters = bindParameters;
    this.buildBound = buildBound;
    this.isTextCurrent = isTextCurrent;
  }

  private readonly text: StatementText;
  private readonly bindParameters: () => unknown[];
  private readonly buildBound: () => SQL;
  private readonly isTextCurrent: (() => boolean) | undefined;
  private fallbackToDrizzle = false;

  get [CACHED_DISPATCH_SQL_TEXT](): string {
    return this.canReuseText() ?
        this.text.sql
      : leadingSqlText(this.buildBound());
  }

  override append(query: SQL): this {
    this.fallbackToDrizzle = true;
    return super.append(query);
  }

  override inlineParams(): this {
    this.fallbackToDrizzle = true;
    return super.inlineParams();
  }

  override toQuery(config: Parameters<SQL["toQuery"]>[0]): DrizzleQuery {
    if (
      config.inlineParams === true ||
      config.paramStartIndex !== undefined ||
      !this.canReuseText()
    )
      return super.toQuery(config);
    // Each strategy's cache is tied to the one compiler and dialect that built it.
    const { sql, typings } = this.text;
    const params = this.bindParameters();
    return typings === undefined ? { sql, params } : { sql, params, typings };
  }

  private canReuseText(): boolean {
    return !this.fallbackToDrizzle && (this.isTextCurrent?.() ?? true);
  }
}

function lazyBoundQuery(buildBound: () => SQL): SQLWrapper {
  return {
    getSQL() {
      return buildBound();
    },
    shouldOmitSQLParens() {
      return true;
    },
  };
}
