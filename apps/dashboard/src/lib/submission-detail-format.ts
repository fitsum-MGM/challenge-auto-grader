export type CategoryKey = 'functional' | 'quality' | 'checklist' | 'hygiene' | 'documentation';

export const CATEGORY_ORDER: readonly CategoryKey[] = [
  'functional',
  'quality',
  'checklist',
  'hygiene',
  'documentation',
];

export const CATEGORY_LABELS: Record<CategoryKey, string> = {
  functional: 'Functional Tests',
  quality: 'Code Quality',
  checklist: 'Requirements Checklist',
  hygiene: 'Repository Hygiene',
  documentation: 'Documentation',
};

export interface CategoryBreakdownItem {
  key: CategoryKey;
  label: string;
  status: 'measured' | 'not_measured';
  weight: number;
  effectiveWeight: number;
  score: number | null;
  contribution: number;
  findings: string[];
}

export interface QualityHygieneMetrics {
  lintErrors: number | null;
  lintWarnings: number | null;
  maxComplexity: number | null;
  averageComplexity: number | null;
  hygienePenalties: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function extractCategoryFindings(key: CategoryKey, cat: Record<string, unknown>): string[] {
  const findings: string[] = [];
  const notes = toStringArray(cat.notes);
  for (const note of notes) {
    findings.push(note);
  }

  const details = isRecord(cat.details) ? cat.details : null;
  if (!details) {
    return findings;
  }

  if (key === 'functional') {
    const tests = Array.isArray(details.tests) ? details.tests : [];
    for (const t of tests) {
      if (isRecord(t) && typeof t.id === 'string' && typeof t.status === 'string') {
        const earned = typeof t.earned === 'number' ? t.earned : 0;
        const points = typeof t.points === 'number' ? t.points : 0;
        findings.push(`${t.id}: ${t.status} (${earned}/${points} pts)`);
      }
    }
  } else if (key === 'checklist') {
    const satisfied = toStringArray(details.satisfied);
    const unsatisfied = toStringArray(details.unsatisfied);
    for (const req of satisfied) {
      findings.push(`Satisfied: ${req}`);
    }
    for (const req of unsatisfied) {
      findings.push(`Unsatisfied: ${req}`);
    }
  } else if (key === 'hygiene') {
    const penalties = Array.isArray(details.penaltiesApplied) ? details.penaltiesApplied : [];
    for (const p of penalties) {
      if (isRecord(p) && typeof p.code === 'string' && typeof p.points === 'number') {
        const items = toStringArray(p.items);
        const suffix = items.length > 0 ? ` [${items.join(', ')}]` : '';
        findings.push(`Penalty ${p.code}: -${p.points} pts${suffix}`);
      }
    }
    for (const f of toStringArray(details.findings)) {
      findings.push(f);
    }
  } else {
    for (const f of toStringArray(details.findings)) {
      findings.push(f);
    }
  }

  return findings;
}

export function parseScoreBreakdownCategories(scoreBreakdown: unknown): CategoryBreakdownItem[] {
  if (!isRecord(scoreBreakdown) || !isRecord(scoreBreakdown.categories)) {
    return [];
  }

  const categories = scoreBreakdown.categories;
  const result: CategoryBreakdownItem[] = [];

  for (const key of CATEGORY_ORDER) {
    const rawCat = categories[key];
    if (!isRecord(rawCat)) {
      continue;
    }

    const status = rawCat.status === 'not_measured' ? 'not_measured' : 'measured';
    const weight = typeof rawCat.weight === 'number' ? rawCat.weight : 0;
    const effectiveWeight =
      typeof rawCat.effectiveWeight === 'number' ? rawCat.effectiveWeight : weight;
    const score = typeof rawCat.score === 'number' ? rawCat.score : null;
    const contribution = typeof rawCat.contribution === 'number' ? rawCat.contribution : 0;

    result.push({
      key,
      label: CATEGORY_LABELS[key],
      status,
      weight,
      effectiveWeight,
      score,
      contribution,
      findings: extractCategoryFindings(key, rawCat),
    });
  }

  return result;
}

export function extractQualityHygieneMetrics(scoreBreakdown: unknown): QualityHygieneMetrics {
  const empty: QualityHygieneMetrics = {
    lintErrors: null,
    lintWarnings: null,
    maxComplexity: null,
    averageComplexity: null,
    hygienePenalties: [],
  };

  if (!isRecord(scoreBreakdown) || !isRecord(scoreBreakdown.categories)) {
    return empty;
  }

  const categories = scoreBreakdown.categories;
  const qualityCat = isRecord(categories.quality) ? categories.quality : null;
  const qualityDetails = qualityCat && isRecord(qualityCat.details) ? qualityCat.details : null;

  const hygieneCat = isRecord(categories.hygiene) ? categories.hygiene : null;
  const hygieneDetails = hygieneCat && isRecord(hygieneCat.details) ? hygieneCat.details : null;

  const penalties: string[] = [];
  if (hygieneDetails && Array.isArray(hygieneDetails.penaltiesApplied)) {
    for (const p of hygieneDetails.penaltiesApplied) {
      if (isRecord(p) && typeof p.code === 'string' && typeof p.points === 'number') {
        penalties.push(`${p.code} (-${p.points})`);
      }
    }
  }

  return {
    lintErrors:
      qualityDetails && typeof qualityDetails.errorCount === 'number'
        ? qualityDetails.errorCount
        : null,
    lintWarnings:
      qualityDetails && typeof qualityDetails.warningCount === 'number'
        ? qualityDetails.warningCount
        : null,
    maxComplexity:
      qualityDetails && typeof qualityDetails.maxComplexity === 'number'
        ? qualityDetails.maxComplexity
        : null,
    averageComplexity:
      qualityDetails && typeof qualityDetails.averageComplexity === 'number'
        ? qualityDetails.averageComplexity
        : null,
    hygienePenalties: penalties,
  };
}

export function formatIsoTimestamp(iso: string | null): string {
  if (!iso) {
    return '—';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}
