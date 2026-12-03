import type {
  ActualBuildMeasurements,
  CostModelConfig,
  EstimatedAwsCosts,
} from '../types';

/**
 * Default configurable AWS cost model for ap-south-1 CodeBuild (BUILD_GENERAL1_SMALL),
 * S3 artifact uploads, and Lambda deployment API calls.
 */
export const DEFAULT_COST_MODEL: CostModelConfig = {
  codebuildComputeType: 'BUILD_GENERAL1_SMALL',
  codebuildUsdPerMinute: 0.005,
  s3PutUsdPerRequest: 0.000005,
  lambdaUpdateUsdPerRequest: 0.0000002,
  sharedSetupSeconds: 30,
  perServiceBuildSeconds: 15,
  perServiceReuseSeconds: 2,
};

/**
 * Estimates AWS pipeline execution cost strictly from measured service counts,
 * artifact counts, and configured CodeBuild cloud step assumptions.
 * Kept structurally separate from `ActualBuildMeasurements`.
 */
export function estimateBuildCost(
  measurements: ActualBuildMeasurements,
  config: CostModelConfig = DEFAULT_COST_MODEL,
): EstimatedAwsCosts {
  const activeServicesCount =
    measurements.servicesBuiltCount + measurements.servicesReusedCount;

  const modeledCloudSeconds =
    activeServicesCount === 0
      ? 0
      : config.sharedSetupSeconds +
        measurements.servicesBuiltCount * config.perServiceBuildSeconds +
        measurements.servicesReusedCount * config.perServiceReuseSeconds +
        measurements.bundleDurationMs / 1000;

  const assumedCodeBuildBillableMinutes =
    modeledCloudSeconds === 0
      ? 0
      : Number(Math.max(1, modeledCloudSeconds / 60).toFixed(4));

  const estimatedCodeBuildUsd = Number(
    (assumedCodeBuildBillableMinutes * config.codebuildUsdPerMinute).toFixed(6),
  );

  // One S3 PUT per built artifact zip + 1 manifest upload when active.
  const s3PutRequests =
    measurements.servicesBuiltCount > 0 ? measurements.servicesBuiltCount + 1 : 0;
  const estimatedS3PutUsd = Number(
    (s3PutRequests * config.s3PutUsdPerRequest).toFixed(6),
  );

  // Per deployed service: UpdateFunctionCode + PublishVersion + UpdateAlias (3 requests)
  const lambdaApiRequests = activeServicesCount * 3;
  const estimatedLambdaApiUsd = Number(
    (lambdaApiRequests * config.lambdaUpdateUsdPerRequest).toFixed(6),
  );

  const estimatedTotalUsd = Number(
    (estimatedCodeBuildUsd + estimatedS3PutUsd + estimatedLambdaApiUsd).toFixed(6),
  );

  return {
    disclaimer:
      'Estimated AWS charges calculated from CostModelConfig; not billed invoice data.',
    assumedCodeBuildBillableMinutes,
    estimatedCodeBuildUsd,
    estimatedS3PutUsd,
    estimatedLambdaApiUsd,
    estimatedTotalUsd,
  };
}
