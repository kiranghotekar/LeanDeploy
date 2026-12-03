import type { ServiceName } from '../engine/types';

export interface BenchmarkScenario {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly changedFiles: readonly string[];
  readonly expectedIntelligentServices: readonly ServiceName[];
}

export const BENCHMARK_SCENARIOS: readonly BenchmarkScenario[] = [
  {
    id: 'image-handler-change',
    name: 'Single Independent Service (image-service)',
    description: 'Modifies only services/image-service/handler.ts.',
    changedFiles: ['services/image-service/handler.ts'],
    expectedIntelligentServices: ['image-service'],
  },
  {
    id: 'text-handler-change',
    name: 'Single Dependent Service (text-service)',
    description: 'Modifies only services/text-service/handler.ts.',
    changedFiles: ['services/text-service/handler.ts'],
    expectedIntelligentServices: ['text-service'],
  },
  {
    id: 'shared-text-change',
    name: 'Shared Dependency Change (packages/shared/text.ts)',
    description:
      'Modifies shared text utilities impacting text-service and utility-service while leaving image-service unaffected.',
    changedFiles: ['packages/shared/text.ts'],
    expectedIntelligentServices: ['text-service', 'utility-service'],
  },
  {
    id: 'global-lockfile-change',
    name: 'Global Dependency Lockfile (package-lock.json)',
    description: 'Modifies package-lock.json triggering safe full-build fallback across all three services.',
    changedFiles: ['package-lock.json'],
    expectedIntelligentServices: ['image-service', 'text-service', 'utility-service'],
  },
  {
    id: 'docs-only-change',
    name: 'Documentation Only (README.md + docs/)',
    description: 'Modifies only markdown documentation files requiring zero service builds.',
    changedFiles: ['README.md', 'docs/architecture.md'],
    expectedIntelligentServices: [],
  },
];
