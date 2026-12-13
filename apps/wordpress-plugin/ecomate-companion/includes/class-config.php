<?php
/**
 * EcoMate bridge config sync — authenticated pull, config is truth.
 *
 * External-site tracking model (FINAL, Boss 2026-12-10,
 * docs/external-site-tracking-model.md): pixel/dataset IDs and server
 * tokens are configured ONCE in EcoMate; this plugin pulls them over the
 * HMAC-signed bridge after authenticating as a real tenant store. There
 * are NO manual pixel/token fields in WP admin — a site that has not
 * authenticated against EcoMate gets no tracking at all (auth gate).
 *
 * Expected config shape (GET /api/store-bridge/v1/config, alignment
 * verified 2026-12-10). Canonical credentials live in
 * `serverCredentials` {meta[] {pixelId,accessToken}, tiktok
 * {pixelCode,accessToken}|null, ga4 {measurementId,apiSecret}|null,
 * googleAds {conversionId,conversionLabel,labels}|null}; the backend
 * also mirrors tokens into `platforms.*` for this plugin's shipped
 * shape. Both are read (canonical wins) so either side can move first.
 * Absent token = that platform sends browser-only, nothing invented:
 *   platforms.meta.destinations[] {pixelId, accessToken?, testEventCode?}
 *     (legacy platforms.meta.pixelIds[] still read, browser-only;
 *     server-only destinations arrive via serverCredentials.meta and
 *     are flagged browserPixelEnabled=false so no browser pixel inits)
 *   platforms.tiktok {pixelCode, accessToken?}
 *   platforms.ga4 {measurementId, apiSecret?, serverEvents?}
 *   platforms.googleAds {conversionId?, conversionLabel? (Purchase
 *     label — never fired on site), labels?{event:label} pre-purchase}
 *   platforms.clarity {projectId}
 *   externalTracking {suppressPurchaseOnSite, contentId:'sku', ...}
 *   consent {required}
 *   wordpressCompanion {orderRestriction, incompleteCapture,
 *     phoneValidation, codCeiling}
 *
 * Tokens from config are server-side only: never enqueued to the
 * browser, never rendered in admin, cache option non-autoloaded.
 * Cached 15 min transient + last-good option; stale copy honoured at
 * most STALE_MAX_SECONDS so a downgraded tenant cannot run tracking
 * forever on an old config (downgrade rule in the model doc).
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Config {

	private const TRANSIENT         = 'ecomate_companion_config';
	private const FAIL_TRANSIENT    = 'ecomate_companion_config_fail';
	private const OPTION            = 'ecomate_companion_config_cache';
	private const FETCHED_AT_OPTION = 'ecomate_companion_config_fetched_at';
	private const TTL               = 15 * MINUTE_IN_SECONDS;
	private const STALE_MAX_SECONDS = 7 * DAY_IN_SECONDS;

	/** @var array<string,mixed>|null Per-request memo. */
	private static ?array $memo = null;
	private static bool $memo_loaded = false;

	/** @return array<string,mixed>|null */
	public static function get(): ?array {
		if ( self::$memo_loaded ) {
			return self::$memo;
		}
		self::$memo_loaded = true;
		if ( ! EcoMate_Companion_Settings::is_connected_configured() ) {
			return null;
		}
		$cached = get_transient( self::TRANSIENT );
		if ( is_array( $cached ) ) {
			self::$memo = $cached;
			return $cached;
		}
		// Negative cache: a failed fetch must not add a blocking API
		// call (up to the client timeout) to every page load while
		// EcoMate is unreachable. refresh()/clear() bypass it.
		$fresh = get_transient( self::FAIL_TRANSIENT )
			? null
			: EcoMate_Companion_Api_Client::fetch_config();
		if ( is_array( $fresh ) ) {
			delete_transient( self::FAIL_TRANSIENT );
			set_transient( self::TRANSIENT, $fresh, self::TTL );
			update_option( self::OPTION, $fresh, false );
			update_option( self::FETCHED_AT_OPTION, time(), false );
			self::$memo = $fresh;
			return $fresh;
		}
		set_transient( self::FAIL_TRANSIENT, 1, MINUTE_IN_SECONDS );
		$stale      = get_option( self::OPTION, null );
		$fetched_at = (int) get_option( self::FETCHED_AT_OPTION, 0 );
		if ( is_array( $stale ) && $fetched_at > 0
			&& ( time() - $fetched_at ) <= self::STALE_MAX_SECONDS ) {
			set_transient( self::TRANSIENT, $stale, MINUTE_IN_SECONDS );
			self::$memo = $stale;
			return $stale;
		}
		return null;
	}

	public static function refresh(): ?array {
		delete_transient( self::TRANSIENT );
		delete_transient( self::FAIL_TRANSIENT );
		self::$memo        = null;
		self::$memo_loaded = false;
		return self::get();
	}

	public static function clear(): void {
		delete_transient( self::TRANSIENT );
		delete_transient( self::FAIL_TRANSIENT );
		delete_option( self::OPTION );
		delete_option( self::FETCHED_AT_OPTION );
		self::$memo        = null;
		self::$memo_loaded = false;
	}

	/**
	 * Auth gate: true only when this site has authenticated against
	 * EcoMate (signed config fetch succeeded, not stale past window).
	 */
	public static function is_authenticated(): bool {
		return null !== self::get();
	}

	/** @return array<string,mixed> */
	public static function companion(): array {
		$c = self::get();
		return isset( $c['wordpressCompanion'] ) && is_array( $c['wordpressCompanion'] )
			? $c['wordpressCompanion']
			: array();
	}

	/** @return array<string,mixed> */
	public static function order_restriction(): array {
		$wc = self::companion();
		return isset( $wc['orderRestriction'] ) && is_array( $wc['orderRestriction'] )
			? $wc['orderRestriction']
			: array();
	}

	public static function feature_enabled( string $key, string $local_setting ): bool {
		$wc = self::companion();
		if ( isset( $wc[ $key ] ) && is_array( $wc[ $key ] ) && array_key_exists( 'enabled', $wc[ $key ] ) ) {
			return (bool) $wc[ $key ]['enabled'];
		}
		$s = EcoMate_Companion_Settings::get();
		return ! empty( $s[ $local_setting ] );
	}

	public static function consent_required(): bool {
		$c = self::get();
		return ! empty( $c['consent']['required'] );
	}

	/**
	 * Entitled platforms from EcoMate config ONLY. Unauthenticated =
	 * everything empty (auth gate; no local pixel fallback exists).
	 * Server tokens included for PHP direct sending; enqueue code must
	 * pick public ids only — never pass this array to the browser.
	 *
	 * @return array<string,mixed>
	 */
	public static function platforms(): array {
		$out = array(
			'meta'       => array(),
			'tiktok'     => array( 'pixelCode' => '', 'accessToken' => '' ),
			'ga4'        => array( 'measurementId' => '', 'apiSecret' => '', 'serverEvents' => false ),
			'google_ads' => array( 'conversionId' => '', 'labels' => array() ),
			'clarity'    => '',
		);
		$c = self::get();
		if ( null === $c ) {
			return $out;
		}
		$p = isset( $c['platforms'] ) && is_array( $c['platforms'] ) ? $c['platforms'] : array();

		// Entitlement guard: an explicit entitled=false in config wins
		// even if enabled is set (backend ga4/clarity enabled flags are
		// not entitlement-gated today; never run a platform the tenant
		// has not taken). Absent entitled = older config, enabled rules.
		$entitled = static function ( $platform ) {
			return ! is_array( $platform )
				|| ! array_key_exists( 'entitled', $platform )
				|| ! empty( $platform['entitled'] );
		};
		if ( ! empty( $p['meta']['enabled'] ) && $entitled( $p['meta'] ?? null ) ) {
			$seen = array();
			if ( ! empty( $p['meta']['destinations'] ) && is_array( $p['meta']['destinations'] ) ) {
				foreach ( $p['meta']['destinations'] as $d ) {
					if ( ! is_array( $d ) || empty( $d['pixelId'] ) ) {
						continue;
					}
					$id = (string) $d['pixelId'];
					if ( isset( $seen[ $id ] ) ) {
						continue;
					}
					$seen[ $id ]   = true;
					$out['meta'][] = array(
						'pixelId'             => $id,
						'accessToken'         => isset( $d['accessToken'] ) ? (string) $d['accessToken'] : '',
						'testEventCode'       => isset( $d['testEventCode'] ) ? (string) $d['testEventCode'] : '',
						'browserPixelEnabled' => true,
					);
				}
			} elseif ( ! empty( $p['meta']['pixelIds'] ) && is_array( $p['meta']['pixelIds'] ) ) {
				foreach ( $p['meta']['pixelIds'] as $id ) {
					$id = (string) $id;
					if ( '' === $id || isset( $seen[ $id ] ) ) {
						continue;
					}
					$seen[ $id ]   = true;
					$out['meta'][] = array( 'pixelId' => $id, 'accessToken' => '', 'testEventCode' => '', 'browserPixelEnabled' => true );
				}
			}
		}
		if ( ! empty( $p['tiktok']['enabled'] ) && $entitled( $p['tiktok'] ?? null ) && ! empty( $p['tiktok']['pixelCode'] ) ) {
			$out['tiktok'] = array(
				'pixelCode'   => (string) $p['tiktok']['pixelCode'],
				'accessToken' => isset( $p['tiktok']['accessToken'] ) ? (string) $p['tiktok']['accessToken'] : '',
			);
		}
		if ( ! empty( $p['ga4']['enabled'] ) && $entitled( $p['ga4'] ?? null ) && ! empty( $p['ga4']['measurementId'] ) ) {
			$out['ga4'] = array(
				'measurementId' => (string) $p['ga4']['measurementId'],
				'apiSecret'     => isset( $p['ga4']['apiSecret'] ) ? (string) $p['ga4']['apiSecret'] : '',
				'serverEvents'  => ! empty( $p['ga4']['serverEvents'] ),
			);
		}
		if ( ! empty( $p['googleAds']['enabled'] ) && $entitled( $p['googleAds'] ?? null ) && ! empty( $p['googleAds']['conversionId'] ) ) {
			$labels = array();
			if ( isset( $p['googleAds']['labels'] ) && is_array( $p['googleAds']['labels'] ) ) {
				foreach ( $p['googleAds']['labels'] as $event => $label ) {
					$labels[ sanitize_key( (string) $event ) ] = sanitize_text_field( (string) $label );
				}
			}
			$out['google_ads'] = array(
				'conversionId' => (string) $p['googleAds']['conversionId'],
				'labels'       => $labels,
			);
		}
		// Canonical credentials (serverCredentials) — fill/override the
		// platforms.* mirror, and add server-only Meta destinations.
		$sc = isset( $c['serverCredentials'] ) && is_array( $c['serverCredentials'] )
			? $c['serverCredentials'] : array();
		if ( ! empty( $p['meta']['enabled'] ) && $entitled( $p['meta'] ?? null ) && ! empty( $sc['meta'] ) && is_array( $sc['meta'] ) ) {
			$by_id = array();
			foreach ( $out['meta'] as $i => $d ) {
				$by_id[ $d['pixelId'] ] = $i;
			}
			foreach ( $sc['meta'] as $d ) {
				if ( ! is_array( $d ) || empty( $d['pixelId'] ) ) {
					continue;
				}
				$id = (string) $d['pixelId'];
				if ( isset( $by_id[ $id ] ) ) {
					if ( ! empty( $d['accessToken'] ) ) {
						$out['meta'][ $by_id[ $id ] ]['accessToken'] = (string) $d['accessToken'];
					}
				} else {
					$out['meta'][] = array(
						'pixelId'             => $id,
						'accessToken'         => isset( $d['accessToken'] ) ? (string) $d['accessToken'] : '',
						'testEventCode'       => '',
						'browserPixelEnabled' => false,
					);
				}
			}
		}
		if ( '' === $out['tiktok']['accessToken'] && ! empty( $sc['tiktok']['accessToken'] )
			&& ! empty( $p['tiktok']['enabled'] ) && $entitled( $p['tiktok'] ?? null ) ) {
			$out['tiktok']['accessToken'] = (string) $sc['tiktok']['accessToken'];
			if ( '' === $out['tiktok']['pixelCode'] && ! empty( $sc['tiktok']['pixelCode'] ) ) {
				$out['tiktok']['pixelCode'] = (string) $sc['tiktok']['pixelCode'];
			}
		}
		if ( ! empty( $sc['ga4']['apiSecret'] )
			&& ! empty( $p['ga4']['enabled'] ) && $entitled( $p['ga4'] ?? null ) ) {
			// Canonical ga4 credentials are emitted only when EcoMate's
			// GA4 server toggle is on, so their presence also means
			// serverEvents — even if the platforms.* mirror lags.
			if ( '' === $out['ga4']['apiSecret'] ) {
				$out['ga4']['apiSecret'] = (string) $sc['ga4']['apiSecret'];
			}
			if ( '' === $out['ga4']['measurementId'] && ! empty( $sc['ga4']['measurementId'] ) ) {
				$out['ga4']['measurementId'] = (string) $sc['ga4']['measurementId'];
			}
			$out['ga4']['serverEvents'] = true;
		}
		if ( '' === $out['google_ads']['conversionId'] && ! empty( $sc['googleAds']['conversionId'] )
			&& ! empty( $p['googleAds']['enabled'] ) && $entitled( $p['googleAds'] ?? null ) ) {
			$labels = array();
			if ( isset( $sc['googleAds']['labels'] ) && is_array( $sc['googleAds']['labels'] ) ) {
				foreach ( $sc['googleAds']['labels'] as $event => $label ) {
					$labels[ sanitize_key( (string) $event ) ] = sanitize_text_field( (string) $label );
				}
			}
			$out['google_ads'] = array(
				'conversionId' => (string) $sc['googleAds']['conversionId'],
				'labels'       => $labels,
			);
		}
		if ( ! empty( $p['clarity']['enabled'] ) && $entitled( $p['clarity'] ?? null ) && ! empty( $p['clarity']['projectId'] ) ) {
			$out['clarity'] = (string) $p['clarity']['projectId'];
		}
		return $out;
	}
}
