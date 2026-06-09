/**
 * S3 atomic demo — full object lifecycle against a real AWS account.
 *
 * Flow:
 *   1. Create a private bucket (region-aware).
 *   2. Put an object (with content-type + server-side encryption).
 *   3. Get it back and verify the bytes round-trip.
 *   4. List objects under a prefix.
 *   5. Generate a presigned GET URL (time-limited, no credentials needed).
 *   6. Clean everything up (delete object, then bucket).
 *
 * Run:  npm run s3
 *
 * Safe to re-run: the bucket name is derived from the account-agnostic prefix
 * plus a timestamp, and the script deletes what it creates. If it crashes
 * mid-way, see the "Cleanup" section in s3/README.md.
 */
import {
  S3Client,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  DeleteBucketCommand,
  HeadBucketCommand,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { REGION, resourceName, step } from "../shared/env.ts";

const client = new S3Client({ region: REGION });

// Pass --keep to skip cleanup (e.g. to open the presigned URL in a browser).
// Default behavior deletes the object + bucket so nothing lingers in the account.
const keep = process.argv.includes("--keep");

// Bucket names are globally unique across all of AWS, so we add a timestamp.
const bucket = `${resourceName("s3")}-${Date.now()}`;
const key = "hello/world.txt";
const body = "Hello from the S3 atomic demo.\n";

async function main(): Promise<void> {
  step(`Create bucket: ${bucket}`);
  // us-east-1 is special: it must NOT be given a LocationConstraint.
  await client.send(
    new CreateBucketCommand({
      Bucket: bucket,
      ...(REGION === "us-east-1"
        ? {}
        : {
            CreateBucketConfiguration: {
              LocationConstraint: REGION as BucketLocationConstraint,
            },
          }),
    }),
  );
  await client.send(new HeadBucketCommand({ Bucket: bucket }));
  console.log("bucket ready");

  step(`Put object: ${key}`);
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: "text/plain",
      ServerSideEncryption: "AES256",
    }),
  );
  console.log("object uploaded");

  step(`Get object: ${key}`);
  const got = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  const roundTripped = await got.Body!.transformToString();
  console.log(`round-trip ok: ${roundTripped.trim() === body.trim()}`);

  step("List objects under prefix 'hello/'");
  const listed = await client.send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: "hello/" }),
  );
  for (const obj of listed.Contents ?? []) {
    console.log(`- ${obj.Key} (${obj.Size} bytes)`);
  }

  step("Presigned GET URL (valid 5 min)");
  const url = await getSignedUrl(
    client,
    new GetObjectCommand({ Bucket: bucket, Key: key }),
    { expiresIn: 300 },
  );
  console.log(url);

  if (keep) {
    step("Cleanup skipped (--keep)");
    console.log(
      `Bucket left in place: ${bucket}\n` +
        `Delete it when done:\n` +
        `  aws s3 rb s3://${bucket} --force --region ${REGION}`,
    );
    return;
  }

  step("Cleanup");
  await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
  await client.send(new DeleteBucketCommand({ Bucket: bucket }));
  console.log("deleted object + bucket");
}

main().catch((err) => {
  console.error("\nDemo failed:", err);
  console.error(
    `\nIf the bucket "${bucket}" was created, delete it manually:\n` +
      `  aws s3 rb s3://${bucket} --force --region ${REGION}`,
  );
  process.exit(1);
});
