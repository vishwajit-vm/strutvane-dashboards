/**
 * problemResponse: field names that look like Object.prototype members are ordinary keys
 * (a 422 with fieldErrors, never a 500).
 */
import { describe, expect, it } from 'vitest'
import { DashboardsProblem, issue, problemResponse } from '../../src/server/problems.ts'

describe('problemResponse fieldErrors', () => {
  it.each(['__proto__', 'toString', 'constructor', 'hasOwnProperty'])(
    'answers 422 with %s as a field name',
    async (field) => {
      const one = issue(field, 'dashboards.issue.unknown_parameter')
      const problem = new DashboardsProblem('validation_failed', [one, one])
      const response = problemResponse(problem)
      expect(response.status).toBe(422)
      const body = (await response.json()) as { fieldErrors: Record<string, string[]> }
      expect(Object.hasOwn(body.fieldErrors, field)).toBe(true)
      expect(body.fieldErrors[field]).toHaveLength(2)
    },
  )
})
