#!/usr/bin/env bash
set -euo pipefail

STACK_NAME="${STACK_NAME:-campfire-finance}"
REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
CORS_ALLOW_ORIGIN="${CORS_ALLOW_ORIGIN:-http://localhost:5173}"
SYNC_SCHEDULE="${SYNC_SCHEDULE:-}"
LOG_RETENTION_DAYS="${LOG_RETENTION_DAYS:-14}"
ERP_SOURCE="${ERP_SOURCE:-}"
API_ACCESS_KEY="${API_ACCESS_KEY:-${FILE_DOWNLOAD_API_KEY:-}}"
ALARM_NOTIFICATION_EMAIL="${ALARM_NOTIFICATION_EMAIL:-}"
RUN_SEED=0
RUN_SYNC=0
SKIP_DEPLOY=0
DEPLOY_WEB=0

usage() {
  cat <<'EOF'
Usage:
  npm run aws:init -- [options]

Options:
  --stack <name>              CloudFormation/SAM stack name. Default: campfire-finance
  --region <region>           AWS region. Default: us-east-1 or AWS_REGION
  --cors-origin <origin>      Frontend origin allowed by API CORS. Default: http://localhost:5173
  --sync-schedule <expr>      EventBridge schedule expression. Default: template value rate(5 minutes)
  --log-retention-days <n>    CloudWatch Logs retention days. Default: 14
  --erp-source <mock|random>  Sync Lambda ERP data source. Default: template value (mock).
  --api-key <key>             API key for all HTTP API routes. Generated if omitted.
  --file-api-key <key>        Deprecated alias for --api-key.
  --alarm-email <email>       Email subscription for CloudWatch alarm notifications.
  --seed                      Seed FinanceTable after deploy.
  --sync-once                 Invoke sync Lambda once after deploy.
  --skip-deploy               Only read existing stack outputs and rewrite web/.env.local.
  --deploy-web                Build web/, upload to the web bucket, invalidate CloudFront.
                              Combine with --skip-deploy for a fast frontend-only release.

Environment:
  STACK_NAME, AWS_REGION/AWS_DEFAULT_REGION, CORS_ALLOW_ORIGIN,
  SYNC_SCHEDULE, LOG_RETENTION_DAYS, ERP_SOURCE, API_ACCESS_KEY, ALARM_NOTIFICATION_EMAIL
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stack)
      STACK_NAME="$2"
      shift 2
      ;;
    --region)
      REGION="$2"
      shift 2
      ;;
    --cors-origin)
      CORS_ALLOW_ORIGIN="$2"
      shift 2
      ;;
    --sync-schedule)
      SYNC_SCHEDULE="$2"
      shift 2
      ;;
    --log-retention-days)
      LOG_RETENTION_DAYS="$2"
      shift 2
      ;;
    --erp-source)
      ERP_SOURCE="$2"
      shift 2
      ;;
    --api-key|--file-api-key)
      API_ACCESS_KEY="$2"
      shift 2
      ;;
    --alarm-email)
      ALARM_NOTIFICATION_EMAIL="$2"
      shift 2
      ;;
    --seed)
      RUN_SEED=1
      shift
      ;;
    --sync-once)
      RUN_SYNC=1
      shift
      ;;
    --skip-deploy)
      SKIP_DEPLOY=1
      shift
      ;;
    --deploy-web)
      DEPLOY_WEB=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "error: '$1' is required but not installed or not on PATH." >&2
    exit 1
  fi
}

require_cmd node
require_cmd npm
require_cmd aws
require_cmd sam

if [[ -z "$API_ACCESS_KEY" ]]; then
  API_ACCESS_KEY="$(node -e 'console.log(crypto.randomUUID() + "-" + crypto.randomUUID())')"
fi

if [[ "$SKIP_DEPLOY" -eq 0 ]]; then
  npm install
  npm --prefix web install

  sam build
  PARAMETER_OVERRIDES=(
    "ParameterKey=CorsAllowOrigin,ParameterValue=$CORS_ALLOW_ORIGIN"
    "ParameterKey=LogRetentionDays,ParameterValue=$LOG_RETENTION_DAYS"
    "ParameterKey=ApiAccessKey,ParameterValue=$API_ACCESS_KEY"
  )
  if [[ -n "$SYNC_SCHEDULE" ]]; then
    PARAMETER_OVERRIDES+=("ParameterKey=SyncSchedule,ParameterValue=$SYNC_SCHEDULE")
  fi
  if [[ -n "$ERP_SOURCE" ]]; then
    PARAMETER_OVERRIDES+=("ParameterKey=ErpSource,ParameterValue=$ERP_SOURCE")
  fi
  if [[ -n "$ALARM_NOTIFICATION_EMAIL" ]]; then
    PARAMETER_OVERRIDES+=("ParameterKey=AlarmNotificationEmail,ParameterValue=$ALARM_NOTIFICATION_EMAIL")
  fi

  # --no-confirm-changeset：脚本是一键非交互部署，不在 changeset 确认处卡住。
  # 首次 review 变更可手动跑 `sam deploy --guided` 看 changeset。
  sam deploy \
    --stack-name "$STACK_NAME" \
    --region "$REGION" \
    --capabilities CAPABILITY_IAM \
    --resolve-s3 \
    --no-confirm-changeset \
    --parameter-overrides "${PARAMETER_OVERRIDES[@]}"
fi

OUTPUT_JSON="$(sam list stack-outputs --stack-name "$STACK_NAME" --region "$REGION" --output json)"

read_output() {
  local key="$1"
  OUTPUT_JSON="$OUTPUT_JSON" OUTPUT_KEY="$key" node -e '
    const outputs = JSON.parse(process.env.OUTPUT_JSON);
    const item = outputs.find((entry) => entry.OutputKey === process.env.OUTPUT_KEY);
    if (!item) process.exit(2);
    console.log(item.OutputValue);
  '
}

API_BASE_URL="$(read_output ApiBaseUrl)"
TABLE_NAME="$(read_output TableName)"
SYNC_FUNCTION_NAME="$(read_output SyncFunctionName)"

cat > web/.env.local <<EOF
VITE_API_BASE_URL=$API_BASE_URL
EOF

echo "wrote web/.env.local"
echo "VITE_API_BASE_URL=$API_BASE_URL"
echo "API access key for the web Settings page: $API_ACCESS_KEY"

if [[ "$RUN_SEED" -eq 1 ]]; then
  npm run seed -- --table "$TABLE_NAME"
fi

if [[ "$RUN_SYNC" -eq 1 ]]; then
  aws lambda invoke \
    --region "$REGION" \
    --function-name "$SYNC_FUNCTION_NAME" \
    --payload '{}' \
    /tmp/campfire-finance-sync-response.json >/dev/null
  echo "invoked $SYNC_FUNCTION_NAME; response written to /tmp/campfire-finance-sync-response.json"
fi

if [[ "$DEPLOY_WEB" -eq 1 ]]; then
  WEB_BUCKET_NAME="$(read_output WebBucketName)"
  WEB_DISTRIBUTION_ID="$(read_output WebDistributionId)"
  WEB_URL="$(read_output WebUrl)"

  # --skip-deploy 跳过了上面的 web 依赖安装；这里兜底，缺 node_modules 才装。
  if [[ ! -d web/node_modules ]]; then
    npm --prefix web install
  fi

  # 生产构建：vite build 默认 production 模式，会读上面刚写的 web/.env.local，
  # 把 VITE_API_BASE_URL 编译进静态包（构建期注入，非运行时）。
  npm --prefix web run build

  # 同步到私有桶；--delete 清掉旧产物，避免 stale chunk 残留。
  aws s3 sync web/dist "s3://$WEB_BUCKET_NAME" --delete --region "$REGION"

  # 失效 CloudFront 缓存，让本次改动立刻可见（否则要等 TTL）。
  aws cloudfront create-invalidation \
    --distribution-id "$WEB_DISTRIBUTION_ID" \
    --paths "/*" >/dev/null

  echo "published web to $WEB_URL (invalidated CloudFront cache)"
fi

echo "done. Restart Vite after env changes: npm --prefix web run dev -- --host 127.0.0.1"
