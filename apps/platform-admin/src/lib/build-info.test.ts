import { describe, expect, it } from 'vitest';
import { buildIdentity, buildStamp, consoleEnvironment } from './build-info';

describe('build identity (§39)', () => {
  it('shortens the baked SHA to the image-tag form', () => {
    expect(buildStamp('2fc545613acf557c349c4c33ac085fd2a8b4aca8')).toBe('2fc5456');
    expect(buildStamp(' 2fc545613a ')).toBe('2fc5456');
  });

  it('shows dev when no SHA was baked (local build)', () => {
    expect(buildStamp(undefined)).toBe('dev');
    expect(buildStamp(null)).toBe('dev');
    expect(buildStamp('')).toBe('dev');
  });

  it('names staging from the hostname label', () => {
    expect(consoleEnvironment('saas.staging.em.commercians.com')).toBe('Staging');
    expect(consoleEnvironment('staging.example.com')).toBe('Staging');
  });

  it('names production and local hosts', () => {
    expect(consoleEnvironment('em.commercians.com')).toBe('Production');
    expect(consoleEnvironment('localhost')).toBe('Local');
    expect(consoleEnvironment('127.0.0.1')).toBe('Local');
    expect(consoleEnvironment('')).toBe('Local');
    expect(consoleEnvironment(undefined)).toBe('Local');
  });

  it('does not call a host staging for a substring across labels', () => {
    expect(consoleEnvironment('em.commercians.com')).not.toBe('Staging');
  });

  it('renders environment and stamp together', () => {
    expect(
      buildIdentity('2fc545613acf', 'saas.staging.em.commercians.com'),
    ).toBe('Staging · 2fc5456');
    expect(buildIdentity(undefined, 'localhost')).toBe('Local · dev');
  });
});
