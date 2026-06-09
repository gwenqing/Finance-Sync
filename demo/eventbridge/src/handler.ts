import type { ScheduledEvent } from "aws-lambda";

export async function handler(event: ScheduledEvent): Promise<void> {
  console.log(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "info",
      service: "eventbridge-demo",
      message: "scheduled event received",
      schedule_time: event.time,
      rule_arn: event.resources?.[0],
      event_id: event.id,
    }),
  );
}
