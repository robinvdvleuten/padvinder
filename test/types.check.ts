import type { TrefferErrorCode } from "treffer";
import {
  isDiagnostic,
  query,
  relocate,
  type PadvinderDiagnostic,
  type PadvinderErrorCode,
  type QueryPath,
  type QueryRunner,
} from "../lib/index.js";

const run: QueryRunner = query("$.rows[*]");
const paths: readonly QueryPath[] = run.paths;
paths[0][0] satisfies "$" | "@";
const step = paths[0][1];

if (step?.[0] === "name") {
  step[1] satisfies string;
}

run({}) satisfies any[];
run.functions satisfies readonly string[];
run.singular satisfies boolean;

const failure: unknown = null;
if (isDiagnostic(failure)) {
  failure satisfies PadvinderDiagnostic;
  // Widened by design: a pattern literal rejected at compile time carries
  // Treffer's code, because Treffer is what decided the pattern was wrong.
  failure.code satisfies PadvinderErrorCode | TrefferErrorCode | undefined;
  relocate(failure, { prefix: "data: ", offset: 1 }) satisfies PadvinderDiagnostic;
  relocate(failure, { span: [16, 24] }) satisfies PadvinderDiagnostic;
}
if (run.isDiagnostic(failure)) {
  failure satisfies PadvinderDiagnostic;
  failure.code satisfies PadvinderErrorCode | TrefferErrorCode | undefined;
}

// @ts-expect-error metadata arrays are readonly
run.paths.push(["$"]);
// @ts-expect-error path tuples are readonly
run.paths[0][0] = "@";
// @ts-expect-error function metadata is readonly
run.functions.push("extra");
