<?php
/**
 * EcoMate bridge API client.
 *
 * Uses the EXISTING signed endpoint (backend: stores/webhooks/
 * store-bridge.controller.ts):
 *   GET {api_url}/api/store-bridge/v1/contact-check
 *       ?storeId=&phone=&ip=&timestamp=&signature=
 *   signature = hex HMAC-SHA256 over "{phone}.{ip}.{timestamp}"
 *               keyed with the store webhook secret (bridge secret here).
 *   timestamp = epoch seconds, 5-minute replay window server-side.
 * Response: { "blocked": bool, "reasons": ["ip_blocked"|"phone_blocked"|"account_suspended"] }
 *
 * Read-only by construction server-side; enforcement is this plugin's job.
 * HTTP goes through the WordPress HTTP API (wp_remote_get), never raw curl.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Api_Client {

	private const TIMEOUT_SECONDS = 3;

	/**
	 * @return array{blocked:bool,reasons:string[]}|null Null = could not
	 *         determine (unconfigured, network error, non-200). The caller
	 *         applies the merchant's fail-open / fail-closed setting.
	 */
	public static function contact_check( string $phone, string $ip ): ?array {
		$s = EcoMate_Companion_Settings::get();
		if ( ! EcoMate_Companion_Settings::is_connected_configured() ) {
			return null;
		}
		$timestamp = (string) time();
		$signature = hash_hmac( 'sha256', $phone . '.' . $ip . '.' . $timestamp, (string) $s['bridge_secret'] );
		$url       = $s['api_url'] . '/api/store-bridge/v1/contact-check?' . http_build_query(
			array(
				'storeId'   => $s['store_id'],
				'phone'     => $phone,
				'ip'        => $ip,
				'timestamp' => $timestamp,
				'signature' => $signature,
			)
		);
		$response  = wp_remote_get(
			$url,
			array(
				'timeout'   => self::TIMEOUT_SECONDS,
				'sslverify' => true,
				'headers'   => array( 'Accept' => 'application/json' ),
				'user-agent' => 'EcoMateCompanion/' . ECOMATE_COMPANION_VERSION . '; ' . home_url(),
			)
		);
		if ( is_wp_error( $response ) || 200 !== wp_remote_retrieve_response_code( $response ) ) {
			return null;
		}
		$body = json_decode( wp_remote_retrieve_body( $response ), true );
		if ( ! is_array( $body ) || ! array_key_exists( 'blocked', $body ) ) {
			return null;
		}
		return array(
			'blocked' => (bool) $body['blocked'],
			'reasons' => isset( $body['reasons'] ) && is_array( $body['reasons'] ) ? array_map( 'strval', $body['reasons'] ) : array(),
		);
	}

	/** Real verification: an empty phone/IP check must still authenticate. */
	public static function test_connection(): bool {
		return null !== self::contact_check( '', '' );
	}
}
