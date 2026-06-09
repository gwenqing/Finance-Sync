/**
 * API Gateway atomic demo — a Lambda behind an HTTP API.
 *
 * This shows the HTTP API v2 contract: the function receives an
 * APIGatewayProxyEventV2 (method, path, query string, headers, body) and
 * must return an APIGatewayProxyResultV2 (statusCode, headers, body string).
 *
 * Routes (wired in template.yaml):
 *   GET  /hello?name=<x>   -> greet by name (query string)
 *   POST /echo             -> echo the JSON body back
 *
 * The focus is the request/response mapping, input handling, and consistent
 * JSON + status codes — the kind of glue every HTTP-API Lambda needs.
 */
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";

/** Build a JSON HTTP response with a consistent shape. */
function json(statusCode: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export const handler = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyResultV2> => {
  // routeKey looks like "GET /hello" or "POST /echo".
  const route = event.routeKey;
  console.log("request", JSON.stringify({ route, query: event.queryStringParameters }));

  try {
    if (route === "GET /hello") {
      const name = event.queryStringParameters?.name?.trim() || "world";
      return json(200, { message: `Hello, ${name}!` });
    }

    if (route === "POST /echo") {
      // Body may be base64-encoded depending on the content type.
      const raw = event.isBase64Encoded
        ? Buffer.from(event.body ?? "", "base64").toString()
        : event.body ?? "";
      let parsed: unknown;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        return json(400, { error: "body must be valid JSON" });
      }
      return json(200, { youSent: parsed });
    }

    // No matching route — HTTP API would normally 404 on its own, but an
    // explicit fallback keeps the contract clear if routes change.
    return json(404, { error: `no route for ${route}` });
  } catch (err) {
    // Never leak internals to the caller; log the detail, return a generic 500.
    console.error("unhandled error", err);
    return json(500, { error: "internal server error" });
  }
};
