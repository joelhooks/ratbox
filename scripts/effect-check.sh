#!/usr/bin/env bash
set -euo pipefail
rules=(
  anyUnknownInErrorContext unsafeEffectTypeAssertion floatingEffect floatingEffectInVitest
  missingStarInYieldEffectGen missingReturnYieldStar missingEffectContext missingEffectError
  missingLayerContext leakingRequirements globalErrorInEffectCatch globalErrorInEffectFailure
  unknownInEffectCatch tryCatchInEffectGen returnEffectInGen runEffectInsideEffect instanceOfSchema
  preferSchemaTaggedError extendsNativeError globalDateInEffect
)
IFS=,
effect-tsrs diagnostics --strict -p tsconfig.json --rules "${rules[*]}"
