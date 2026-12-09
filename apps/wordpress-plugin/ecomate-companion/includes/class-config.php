<?php
/**
 * EcoMate bridge config sync (Phase 2 endpoint, now wired).
 *
 * GET /api/store-bridge/v1/config returns non-secret tenant config:
 * entitled/enabled platforms with public pixel ids, BR-24 server-event
 * policy, consent flag, block messages and wordpressCompanion feature
 * settings (order-restriction mode global/site_only, incomplete capture,
 * phone validation, COD ceiling). The merchant configures once in
 * EcoMate; this plugin mirrors. Locally entered pixel ids are only a
 * fallback for unconnected sites — once connected, entitlement in the
 * config decides what may fire, so local ids cannot bypass a platform
 * the tenant has not taken.
 *
 * Cached in a transient (15 min) with the last good copy kept in an
 * option: an EcoMate outage must not strip pixels/restrictions from
 * every page, and checkout never waits on a config fetch per request.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Config {

	private const TRANSIENT = 'ecomate_companion_config';
	private const OPTION    = 'ecomate_companion_config_cache';
	private const TTL       = 15 * MINUTE_IN_SECONDS;

	/** @var array<string,mixed>|null Per-request memo. */
	private static ?array $memo = null;

	/**
	 * Synced config, or null when unconnected / never fetched.
	 *
	 * @return array<string,mixed>|null
	 */
	public static function get(): ?array {
		if ( null !== self::$memo ) {
			return self::$memo;
		}
		if ( ! EcoMate_Companion_Settings::is_connected_configured() ) {
			return null;
		}
		$cached = get_transient( self::TRANSIENT );
		if ( is_array( $cached ) ) {
			self::$memo = $cached;
			return $cached;
		}
		$fresh = EcoMate_Companion_Api_Client::fetch_config();
		if ( is_array( $fresh ) ) {
			set_transient( self::TRANSIENT, $fresh, self::TTL );
			update_option( self::OPTION, $fresh, false );
			self::$memo = $fresh;
			return $fresh;
		}
		// EcoMate unreachable: serve last good copy, retry next request
		// after a short negative-cache so checkout is not stalled.
		$stale = get_option( self::OPTION, null );
		if ( is_array( $stale ) ) {
			set_transient( self::TRANSIENT, $stale, MINUTE_IN_SECONDS );
			self::$memo = $stale;
			return $stale;
		}
		return null;
	}

	/** Force a refetch (connection test / settings save). */
	public static function refresh(): ?array {
		delete_transient( self::TRANSIENT );
		self::$memo = null;
		return self::get();
	}

	public static function clear(): void {
		delete_transient( self::TRANSIENT );
		delete_option( self::OPTION );
		self::$memo = null;
	}

	/** @return array<string,mixed> wordpressCompanion section (may be empty). */
	public static function companion(): array {
		$c = self::get();
		return isset( $c['wordpressCompanion'] ) && is_array( $c['wordpressCompanion'] )
			? $c['wordpressCompanion']
			: array();
	}

	/** @return array<string,mixed> Order-restriction settings. */
	public static function order_restriction(): array {
		$wc = self::companion();
		return isset( $wc['orderRestriction'] ) && is_array( $wc['orderRestriction'] )
			? $wc['orderRestriction']
			: array();
	}

	/**
	 * Feature toggle from synced config when connected, else the local
	 * setting default. $key: incompleteCapture|phoneValidation.
	 */
	public static function feature_enabled( string $key, string $local_setting ): bool {
		$wc = self::companion();
		if ( isset( $wc[ $key ] ) && is_array( $wc[ $key ] ) && array_key_exists( 'enabled', $wc[ $key ] ) ) {
			return (bool) $wc[ $key ]['enabled'];
		}
		$s = EcoMate_Companion_Settings::get();
		return ! empty( $s[ $local_setting ] );
	}

	/**
	 * Public platform ids to inject. Connected: config entitlement wins.
	 * Unconnected: locally entered ids (Phase 1 behaviour).
	 *
	 * @return array{meta:string[],tiktok:string,ga4:string,clarity:string,server_events:bool,external_store_orders:bool}
	 */
	public static function platforms(): array {
		$out = array(
			'meta'                  => array(),
			'tiktok'                => '',
			'ga4'                   => '',
			'clarity'               => '',
			'server_events'         => false,
			'external_store_orders' => false,
		);
		$c = self::get();
		if ( null === $c ) {
			$s             = EcoMate_Companion_Settings::get();
			$out['meta']   = '' !== $s['meta_pixel_id'] ? array( (string) $s['meta_pixel_id'] ) : array();
			$out['tiktok'] = (string) $s['tiktok_pixel_id'];
			$out['ga4']    = (string) $s['ga4_measurement_id'];
			$out['clarity'] = (string) $s['clarity_project_id'];
			return $out;
		}
		$p = isset( $c['platforms'] ) && is_array( $c['platforms'] ) ? $c['platforms'] : array();
		if ( ! empty( $p['meta']['enabled'] ) && ! empty( $p['meta']['pixelIds'] ) && is_array( $p['meta']['pixelIds'] ) ) {
			$out['meta'] = array_values( array_filter( array_map( 'strval', $p['meta']['pixelIds'] ) ) );
		}
		if ( ! empty( $p['tiktok']['enabled'] ) && ! empty( $p['tiktok']['pixelCode'] ) ) {
			$out['tiktok'] = (string) $p['tiktok']['pixelCode'];
		}
		if ( ! empty( $p['ga4']['enabled'] ) && ! empty( $p['ga4']['measurementId'] ) ) {
			$out['ga4'] = (string) $p['ga4']['measurementId'];
		}
		if ( ! empty( $p['clarity']['enabled'] ) && ! empty( $p['clarity']['projectId'] ) ) {
			$out['clarity'] = (string) $p['clarity']['projectId'];
		}
		$out['server_events']         = EcoMate_Companion_Settings::is_connected_configured();
		$out['external_store_orders'] = ! empty( $c['serverEvents']['externalStoreOrders'] );
		return $out;
	}
}
