import { forbidden } from './forbidden';
describe('forbidden', () => {
  it('carries stable code', () => {
    expect(forbidden('IP_BLOCKED', 'blocked').getResponse()).toEqual({
      statusCode: 403, code: 'IP_BLOCKED', message: 'blocked',
    });
  });
});
