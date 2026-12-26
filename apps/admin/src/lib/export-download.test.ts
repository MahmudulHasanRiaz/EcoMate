import { describe, expect, it } from 'vitest'
import { buildExportParams } from './export-download'

describe('buildExportParams', () => {
  it('drops empty filters and stringifies the rest', () => {
    expect(
      buildExportParams({
        search: 'rahim',
        statusId: undefined,
        courier: '',
        trashedOnly: true,
        includeTrashed: false,
        page: 2,
      }),
    ).toEqual({ search: 'rahim', trashedOnly: 'true', page: '2' })
  })

  it('sends a selection as ids, omits it when empty', () => {
    expect(buildExportParams({}, ['a', 'b'])).toEqual({ ids: 'a,b' })
    expect(buildExportParams({}, [])).toEqual({})
    expect(buildExportParams({})).toEqual({})
  })
})
