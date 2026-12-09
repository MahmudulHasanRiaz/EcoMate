<?php
/**
 * EcoMate bridge API client — signed REST (purpose-fit: simple,
 * cacheable config GET, webhook-style event ingestion; no GraphQL/gRPC
 * surface for a WordPress plugin to speak).
 *
 * Routes (backend: stores/webhooks/store-bridge.controller.ts), all
 * HMAC-SHA256 with the store bridge secret + 5-minute replay window,
 * domain-separated so one route's signature cannot transplant:
 *   GET  contact-check     sig over "{phone}.{ip}.{timestamp}"
 *   GET  config            sig over "config.{storeId}.{timestamp}"
 *   GET  restriction-check sig over "restriction.{storeId}.{phone}.{ip}.{timestamp}"
 *   POST tracking/events   sig over "{storeId}.{timestamp}." + rawBody
 *   POST incomplete-orders sig over "incomplete.{storeId}.{timestamp}." + rawBody
 *
 * The secret never reaches the browser: shopper-side events relay
 * through WordPress AJAX and are signed here, server-side.
 * HTTP via wp_remote_* only, TLS verification on.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Api_Client {

	private const TIMEOUT_SECONDS = 3;

	private static function signed_url( string $path, string $message, array $extra_query = array() ): ?string {
		$s = EcoMate_Companion_Settings::get();
		if ( ! EcoMate_Companion_Settings::is_connected_configured() ) {
			return null;
		}
		$timestamp = (string) time();
		$signature = hash_hmac(
			'sha256',
			str_replace( '{timestamp}', $timestamp, $message ),
			(string) $s['bridge_secret']
		);
		$query = array_merge(
			array(
				'storeId'   => $s['store_id'],
				'timestamp' => $timestamp,
				'signature' => $signature,
			),
			$extra_query
		);
		return $s['api_url'] . '/api/store-bridge/v1/' . $path . '?' . http_build_query( $query );
	}

	private static function request_args( int $timeout = self::TIMEOUT_SECONDS ): array {
		return array(
			'timeout'    => $timeout,
			'sslverify'  => true,
			'headers'    => array( 'Accept' => 'application/json' ),
			'user-agent' => 'EcoMateCompanion/' . ECOMATE_COMPANION_VERSION . '; ' . home_url(),
		);
	}

	/** @return array<string,mixed>|null Decoded JSON body, null on any failure. */
	private static function get_json( ?string $url ): ?array {
		if ( null === $url ) {
			return null;
		}
		$response = wp_remote_get( $url, self::request_args() );
		if ( is_wp_error( $response ) || 200 !== wp_remote_retrieve_response_code( $response ) ) {
			return null;
		}
		$body = json_decode( wp_remote_retrieve_body( $response ), true );
		return is_array( $body ) ? $body : null;
	}

	/**
	 * Signed POST of an exact JSON byte string (signature covers the raw
	 * body — encode once, sign those bytes, send those bytes).
	 *
	 * @param array<string,mixed> $payload
	 * @return array<string,mixed>|null
	 */
	private static function post_signed( string $path, string $message_prefix, array $payload, bool $blocking = true ): ?array {
		$s = EcoMate_Companion_Settings::get();
		if ( ! EcoMate_Companion_Settings::is_connected_configured() ) {
			return null;
		}
		$raw = wp_json_encode( $payload );
		if ( false === $raw ) {
			return null;
		}
		$timestamp = (string) time();
		$signature = hash_hmac(
			'sha256',
			str_replace( '{timestamp}', $timestamp, $message_prefix ) . $raw,
			(string) $s['bridge_secret']
		);
		$url  = $s['api_url'] . '/api/store-bridge/v1/' . $path . '?' . http_build_query(
			array(
				'storeId'   => $s['store_id'],
				'timestamp' => $timestamp,
				'signature' => $signature,
			)
		);
		$args = self::request_args();
		$args['headers']['Content-Type'] = 'application/json';
		$args['body']                    = $raw;
		$args['blocking']                = $blocking;
		$response                        = wp_remote_post( $url, $args );
		if ( ! $blocking ) {
			return array( 'accepted' => true, 'status' => 'sent_non_blocking' );
		}
		if ( is_wp_error( $response ) || 200 !== wp_remote_retrieve_response_code( $response ) ) {
			return null;
		}
		$body = json_decode( wp_remote_retrieve_body( $response ), true );
		return is_array( $body ) ? $body : null;
	}

	/**
	 * @return array{blocked:bool,reasons:string[]}|null Null = could not
	 *         determine; caller applies fail-open/fail-closed.
	 */
	public static function contact_check( string $phone, string $ip ): ?array {
		$body = self::get_json(
			self::signed_url(
				'contact-check',
				$phone . '.' . $ip . '.{timestamp}',
				array(
					'phone' => $phone,
					'ip'    => $ip,
				)
			)
		);
		if ( null === $body || ! array_key_exists( 'blocked', $body ) ) {
			return null;
		}
		return array(
			'blocked' => (bool) $body['blocked'],
			'reasons' => isset( $body['reasons'] ) && is_array( $body['reasons'] ) ? array_map( 'strval', $body['reasons'] ) : array(),
		);
	}

	/** @return array<string,mixed>|null Non-secret tenant config. */
	public static function fetch_config(): ?array {
		$s = EcoMate_Companion_Settings::get();
		return self::get_json(
			self::signed_url( 'config', 'config.' . $s['store_id'] . '.{timestamp}' )
		);
	}

	/**
	 * Order-restriction verdict (mode global/site_only per tenant setting).
	 *
	 * @return array<string,mixed>|null Null = EcoMate unreachable.
	 */
	public static function restriction_check( string $phone, string $ip ): ?array {
		$s = EcoMate_Companion_Settings::get();
		return self::get_json(
			self::signed_url(
				'restriction-check',
				'restriction.' . $s['store_id'] . '.' . $phone . '.' . $ip . '.{timestamp}',
				array(
					'phone' => $phone,
					'ip'    => $ip,
				)
			)
		);
	}

	/**
	 * One server tracking event. $payload must carry the deterministic
	 * eventId shared with the browser pixel (dedup), eventName in
	 * snake_case, and externalOrderId for purchase/refund. Ack may carry
	 * the canonical eventId (purchase_{ecomateOrderId}) to adopt.
	 *
	 * @param array<string,mixed> $payload
	 * @return array<string,mixed>|null
	 */
	public static function tracking_event( array $payload ): ?array {
		$s = EcoMate_Companion_Settings::get();
		return self::post_signed(
			'tracking/events',
			$s['store_id'] . '.{timestamp}.',
			$payload
		);
	}

	/**
	 * Incomplete-checkout capture ('capture') / self-purchase close
	 * ('complete') into the EcoMate CheckoutLead queue.
	 *
	 * @param array<string,mixed> $payload
	 * @return array<string,mixed>|null
	 */
	public static function incomplete_order( array $payload, bool $blocking = true ): ?array {
		$s = EcoMate_Companion_Settings::get();
		return self::post_signed(
			'incomplete-orders',
			'incomplete.' . $s['store_id'] . '.{timestamp}.',
			$payload,
			$blocking
		);
	}

	/** Real verification: config fetch must authenticate and answer. */
	public static function test_connection(): bool {
		return null !== self::fetch_config() || null !== self::contact_check( '', '' );
	}
}
