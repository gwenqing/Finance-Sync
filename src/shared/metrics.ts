type MetricUnit = "Count" | "Milliseconds";

export interface MetricValue {
  name: string;
  unit: MetricUnit;
  value: number;
}

export interface MetricContext {
  service: string;
  operation: string;
}

export function emitMetrics(
  context: MetricContext,
  metrics: MetricValue[],
): void {
  if (metrics.length === 0) return;

  const namespace = process.env.METRICS_NAMESPACE ?? "CampfireFinance";
  const timestamp = Date.now();
  const metricNames = metrics.map((metric) => metric.name);

  const line = {
    _aws: {
      Timestamp: timestamp,
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: [["service", "operation"]],
          Metrics: metrics.map((metric) => ({
            Name: metric.name,
            Unit: metric.unit,
          })),
        },
      ],
    },
    service: context.service,
    operation: context.operation,
    ...Object.fromEntries(metrics.map((metric) => [metric.name, metric.value])),
    metric_names: metricNames,
  };

  console.log(JSON.stringify(line));
}
