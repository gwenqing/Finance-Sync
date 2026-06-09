/**
 * Lambda atomic demo — invoke a deployed function from the AWS SDK.
 *
 * Prerequisite: deploy the function first (see lambda/README.md):
 *   cd lambda && sam build && sam deploy --guided
 *
 * Then invoke it. The function name is read from the FUNCTION_NAME env var
 * (printed as a stack output by `sam deploy`), or falls back to the demo
 * default below.
 *
 * Run:  FUNCTION_NAME=<name-from-output> npm run lambda:invoke
 */
import {
  LambdaClient,
  InvokeCommand,
  LogType,
} from "@aws-sdk/client-lambda";
import { REGION, resourceName, step } from "../shared/env.ts";

const client = new LambdaClient({ region: REGION });
const functionName = process.env.FUNCTION_NAME ?? resourceName("lambda-sum");

async function main(): Promise<void> {
  step(`Invoke function: ${functionName}`);

  // Matches the handler's SumEvent contract (src/handler.ts).
  const payload = { numbers: [1, 2, 3, 4, 5] };
  const res = await client.send(
    new InvokeCommand({
      FunctionName: functionName,
      // RequestResponse = synchronous; wait for the result and return it.
      InvocationType: "RequestResponse",
      // Ask Lambda to return the last 4 KB of logs, base64-encoded.
      LogType: LogType.Tail,
      Payload: Buffer.from(JSON.stringify(payload)),
    }),
  );

  step("Response payload");
  const body = Buffer.from(res.Payload ?? new Uint8Array()).toString();
  console.log(body);

  if (res.FunctionError) {
    console.error(`\nFunction returned an error: ${res.FunctionError}`);
  }

  if (res.LogResult) {
    step("Tail logs (last 4 KB)");
    console.log(Buffer.from(res.LogResult, "base64").toString());
  }
}

main().catch((err) => {
  console.error("\nInvoke failed:", err);
  console.error(
    `\nMake sure the function is deployed and FUNCTION_NAME is correct.\n` +
      `Deploy with:  cd lambda && sam build && sam deploy --guided\n` +
      `List functions:  aws lambda list-functions --region ${REGION} --query "Functions[].FunctionName"`,
  );
  process.exit(1);
});
