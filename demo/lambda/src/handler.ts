/**
 * Lambda atomic demo — a minimal, self-contained handler.
 *
 * It is invoked directly (not behind API Gateway) so you can see the raw
 * event-in / result-out contract that every Lambda follows. The "event" is
 * whatever JSON the caller passes; the return value is serialized back to the
 * caller. Async handlers just return a value (or throw) — no callback needed.
 *
 * Business logic here is deliberately trivial (sum a list of numbers) so the
 * focus stays on the Lambda mechanics: typed event, structured logging,
 * input validation, and a clean success/error result shape.
 */

/** Shape of the JSON we expect the caller to send. */
interface SumEvent {
  numbers?: unknown;
}

/** Shape of what we return. */
interface SumResult {
  ok: boolean;
  count: number;
  sum: number;
}

export const handler = async (event: SumEvent): Promise<SumResult> => {
  // CloudWatch captures stdout/stderr — JSON logs are easy to query later.
  console.log("received event", JSON.stringify(event));

  if (!Array.isArray(event?.numbers)) {
    // Throwing surfaces as an error result to the invoker and a log entry.
    throw new Error("event.numbers must be an array of numbers");
  }

  const numbers = event.numbers.map((n) => {
    if (typeof n !== "number" || Number.isNaN(n)) {
      throw new Error(`not a number: ${JSON.stringify(n)}`);
    }
    return n;
  });

  const sum = numbers.reduce((a, b) => a + b, 0);
  return { ok: true, count: numbers.length, sum };
};
