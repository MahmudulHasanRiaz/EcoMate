import { AxiosError } from 'axios'
import { describe, expect, it } from 'vitest'
import { classifyApiError, shouldRetryQuery } from './api-error'
function err(status?: number, data?: any, headers?: any) {
  const e = new AxiosError(status ? `Request failed with status code ${status}` : 'Network Error')
  if (status) e.response = { status, data, headers } as never
  return e
}
describe('classifyApiError', () => {
  it.each([
    ['IP_BLOCKED','ip_blocked'],['ORG_NOT_MEMBER','org'],['FEATURE_NOT_INCLUDED','feature'],
    ['ROLE_DENIED','role'],['PERMISSION_DENIED','permission'],['TENANT_ACCESS_DENIED','tenant'],['PAYMENT_PENDING','payment_pending'],
  ])('maps %s', (code,kind)=>{ const r=classifyApiError(err(403,{code})); expect(r.kind).toBe(kind); expect(r.message).not.toMatch(/403|status code/) })
  it('offline on no response', ()=>expect(classifyApiError(err()).kind).toBe('offline'))
  it('session on 401', ()=>expect(classifyApiError(err(401)).kind).toBe('session'))
  it('waf on cloudflare html 403', ()=>expect(classifyApiError(err(403,'<html>Cloudflare Attention Required</html>')).kind).toBe('waf'))
  it('upstream on AUTH_UPSTREAM_UNAVAILABLE 503 and 429, one retry only', ()=>{
    expect(classifyApiError(err(503,{code:'AUTH_UPSTREAM_UNAVAILABLE'})).kind).toBe('upstream')
    expect(classifyApiError(err(429)).kind).toBe('upstream')
    expect(shouldRetryQuery(0,err(503,{code:'AUTH_UPSTREAM_UNAVAILABLE'}))).toBe(true)
    expect(shouldRetryQuery(1,err(503,{code:'AUTH_UPSTREAM_UNAVAILABLE'}))).toBe(false)
    expect(shouldRetryQuery(1,err(429))).toBe(false)
  })
  it('never retries 403, retries network', ()=>{ expect(shouldRetryQuery(0,err(403))).toBe(false); expect(shouldRetryQuery(0,err())).toBe(true); expect(shouldRetryQuery(3,err())).toBe(false) })
})
