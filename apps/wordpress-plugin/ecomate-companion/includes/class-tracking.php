<?php
/**
 * Tracking — external-site model (FINAL, Boss 2026-12-10).
 *
 * Pre-purchase events (PageView, ViewContent, AddToCart,
 * InitiateCheckout, Search, Lead) go DIRECT from this site to the ad
 * platform, browser AND server side, sharing one event_id per event so
 * Meta/TikTok count once. EcoMate bears no cost for these sends and
 * they are not metered. Server sends use the tenant's own tokens pulled
 * via authenticated EcoMate config (class-config.php); tokens never
 * reach the browser — the browser relays event facts through WP AJAX
 * and PHP signs/sends server-side.
 *
 * Purchase is NEVER fired by this site — not browser (thank-you page
 * included), not server. EcoMate alone sends Purchase (instant /
 * confirmed / delivered per tenant settings, EcoMate order ID) and
 * only that is metered. This plugin's job at order time is attribution:
 * capture fbp/fbc/ttclid/gclid/UTM/session and attach it to the Woo
 * order (order meta, so it travels with the order to EcoMate) for
 * EcoMate's Purchase match quality.
 *
 * content_id = SKU everywhere: variation SKU, else parent SKU, else
 * EcoMate external-ID mapping meta, else product id — never dropped.
 * Consent-aware: opt-out cookie, WP Consent API, the
 * ecomate_companion_tracking_allowed filter, and config consent.required
 * (no granted-consent signal = no marketing events).
 * Auth gate: nothing fires until EcoMate config authenticated.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Tracking {

	/** Pre-purchase only. Purchase/refund deliberately absent. */
	private const EVENTS = array(
		'page_view',
		'view_content',
		'add_to_cart',
		'initiate_checkout',
		'search',
		'lead',
	);

	private const META_EVENT_NAMES = array(
		'page_view'         => 'PageView',
		'view_content'      => 'ViewContent',
		'add_to_cart'       => 'AddToCart',
		'initiate_checkout' => 'InitiateCheckout',
		'search'            => 'Search',
		'lead'              => 'Lead',
	);

	private const TIKTOK_EVENT_NAMES = array(
		'page_view'         => 'Pageview',
		'view_content'      => 'ViewContent',
		'add_to_cart'       => 'AddToCart',
		'initiate_checkout' => 'InitiateCheckout',
		'search'            => 'Search',
		'lead'              => 'SubmitForm',
	);

	private const GA4_EVENT_NAMES = array(
		'page_view'         => 'page_view',
		'view_content'      => 'view_item',
		'add_to_cart'       => 'add_to_cart',
		'initiate_checkout' => 'begin_checkout',
		'search'            => 'search',
		'lead'              => 'generate_lead',
	);

	public static function init(): void {
		add_action( 'wp_enqueue_scripts', array( __CLASS__, 'enqueue' ) );
		add_action( 'wp_ajax_ecomate_companion_event', array( __CLASS__, 'ajax_event' ) );
		add_action( 'wp_ajax_nopriv_ecomate_companion_event', array( __CLASS__, 'ajax_event' ) );
		// Attribution onto the order BEFORE it is sent to EcoMate:
		// classic create-order + block Store API update, with an
		// order-processed fallback for stacks that skip both.
		add_action( 'woocommerce_checkout_create_order', array( __CLASS__, 'attach_attribution' ), 5, 1 );
		add_action( 'woocommerce_store_api_checkout_update_order_from_request', array( __CLASS__, 'attach_attribution' ), 5, 1 );
		add_action( 'woocommerce_checkout_order_processed', array( __CLASS__, 'order_placed' ), 20, 1 );
		add_action( 'woocommerce_store_api_checkout_order_processed', array( __CLASS__, 'order_placed' ), 20, 1 );
	}

	/**
	 * Consent state for marketing tracking. Denied wins: opt-out cookie,
	 * WP Consent API marketing=false, filter=false. When EcoMate config
	 * says consent is required, a granted signal is also needed
	 * (ecomate_consent=granted cookie or WP Consent API marketing=true).
	 */
	public static function tracking_allowed(): bool {
		// phpcs:disable WordPress.Security.ValidatedSanitizedInput -- read-only consent cookies.
		if ( isset( $_COOKIE['ecomate_tracking_optout'] ) ) {
			return false;
		}
		$granted = isset( $_COOKIE['ecomate_consent'] ) && 'granted' === $_COOKIE['ecomate_consent'];
		// phpcs:enable
		if ( function_exists( 'wp_has_consent' ) ) {
			if ( ! wp_has_consent( 'marketing' ) ) {
				return false;
			}
			$granted = true;
		}
		if ( ! apply_filters( 'ecomate_companion_tracking_allowed', true ) ) {
			return false;
		}
		if ( EcoMate_Companion_Config::consent_required() && ! $granted ) {
			return false;
		}
		return true;
	}

	private static function server_direct_enabled(): bool {
		$s = EcoMate_Companion_Settings::get();
		return ! empty( $s['server_tracking_enabled'] )
			&& EcoMate_Companion_Config::is_authenticated()
			&& self::tracking_allowed();
	}

	/**
	 * content_id = SKU: variation SKU, else parent SKU, else EcoMate
	 * external-ID mapping meta, else product id (event never dropped).
	 *
	 * @param mixed $product WC_Product|WC_Product_Variation|null.
	 */
	public static function content_id( $product ): string {
		if ( is_object( $product ) && method_exists( $product, 'get_sku' ) ) {
			$sku = trim( (string) $product->get_sku() );
			if ( '' !== $sku ) {
				return $sku;
			}
			if ( method_exists( $product, 'get_parent_id' ) && $product->get_parent_id()
				&& function_exists( 'wc_get_product' ) ) {
				$parent = wc_get_product( $product->get_parent_id() );
				if ( $parent && '' !== trim( (string) $parent->get_sku() ) ) {
					return trim( (string) $parent->get_sku() );
				}
			}
			if ( method_exists( $product, 'get_meta' ) ) {
				foreach ( array( '_ecomate_external_id', '_ecomate_sku' ) as $meta_key ) {
					$mapped = trim( (string) $product->get_meta( $meta_key ) );
					if ( '' !== $mapped ) {
						return $mapped;
					}
				}
			}
			if ( method_exists( $product, 'get_id' ) ) {
				return (string) $product->get_id();
			}
		}
		return '';
	}

	/** @return array<string,mixed>|null */
	private static function page_context(): ?array {
		if ( function_exists( 'is_product' ) && is_product() && function_exists( 'wc_get_product' ) ) {
			$product = wc_get_product( get_queried_object_id() );
			if ( $product ) {
				return array(
					'type'         => 'product',
					'content_ids'  => array( self::content_id( $product ) ),
					'content_name' => $product->get_name(),
					'value'        => (float) $product->get_price(),
					'currency'     => function_exists( 'get_woocommerce_currency' ) ? get_woocommerce_currency() : 'BDT',
				);
			}
		}
		if ( function_exists( 'is_checkout' ) && is_checkout()
			&& ! ( function_exists( 'is_order_received_page' ) && is_order_received_page() )
			&& function_exists( 'WC' ) && WC()->cart ) {
			$ids      = array();
			$contents = array();
			foreach ( WC()->cart->get_cart() as $item ) {
				$id         = isset( $item['data'] ) ? self::content_id( $item['data'] ) : '';
				$ids[]      = $id;
				$contents[] = array(
					'id'         => $id,
					'quantity'   => (int) ( $item['quantity'] ?? 1 ),
					'item_price' => isset( $item['data'] ) && method_exists( $item['data'], 'get_price' )
						? (float) $item['data']->get_price() : 0.0,
				);
			}
			return array(
				'type'        => 'checkout',
				'content_ids' => array_values( array_filter( $ids ) ),
				'contents'    => $contents,
				'value'       => (float) WC()->cart->get_total( 'edit' ),
				'currency'    => function_exists( 'get_woocommerce_currency' ) ? get_woocommerce_currency() : 'BDT',
			);
		}
		if ( function_exists( 'is_search' ) && is_search() ) {
			return array(
				'type'          => 'search',
				'search_string' => get_search_query(),
			);
		}
		return null;
	}

	public static function enqueue(): void {
		if ( is_admin() ) {
			return;
		}
		// Auth gate + consent: no authenticated EcoMate config, no pixels.
		if ( ! EcoMate_Companion_Config::is_authenticated() || ! self::tracking_allowed() ) {
			return;
		}
		$p = EcoMate_Companion_Config::platforms();
		// Public ids ONLY below — tokens stay in PHP.
		$config = array(
			// Browser pixels only — server-only destinations
			// (browserPixelEnabled=false, via serverCredentials) must
			// never init a browser pixel; ajax_event still sends to them.
			'metaPixelIds'   => array_values(
				array_map(
					static function ( $d ) {
						return $d['pixelId'];
					},
					array_filter(
						$p['meta'],
						static function ( $d ) {
							return ! isset( $d['browserPixelEnabled'] ) || $d['browserPixelEnabled'];
						}
					)
				)
			),
			'tiktokPixelId'  => $p['tiktok']['pixelCode'],
			'ga4Id'          => $p['ga4']['measurementId'],
			// GA4 has NO browser/server dedup: when the server MP send
			// will fire (same conditions ajax_event checks), it is the
			// canonical copy and tracking.js suppresses the browser GA4
			// events (incl. auto page_view) so nothing double-counts.
			// gtag still loads for Google Ads + the _ga cookie the MP
			// client_id is read from. Meta/TikTok dedup on event_id, so
			// both copies stay there.
			'ga4ServerEvents' => self::server_direct_enabled()
				&& '' !== $p['ga4']['apiSecret'] && ! empty( $p['ga4']['serverEvents'] ),
			'googleAdsId'    => $p['google_ads']['conversionId'],
			'googleAdsLabels' => $p['google_ads']['labels'],
			'clarityId'      => $p['clarity'],
			'context'        => self::page_context(),
			'serverDirect'   => self::server_direct_enabled(),
			'ajaxUrl'        => admin_url( 'admin-ajax.php' ),
			'nonce'          => wp_create_nonce( 'ecomate_companion_event' ),
			// Thank-you page: attribution capture only, NEVER Purchase.
			'isOrderReceived' => function_exists( 'is_order_received_page' ) && is_order_received_page(),
		);
		if ( array() === $config['metaPixelIds'] && '' === $config['tiktokPixelId']
			&& '' === $config['ga4Id'] && '' === $config['googleAdsId']
			&& '' === $config['clarityId'] ) {
			return; // Nothing entitled: inject nothing.
		}
		wp_enqueue_script(
			'ecomate-companion-tracking',
			ECOMATE_COMPANION_URL . 'assets/js/tracking.js',
			array(),
			ECOMATE_COMPANION_VERSION,
			true
		);
		wp_add_inline_script(
			'ecomate-companion-tracking',
			'window.EcoMateCompanionTracking = ' . wp_json_encode( $config ) . ';',
			'before'
		);
	}

	/**
	 * Browser → WP AJAX → direct server send to each entitled platform
	 * with the SAME event_id the browser fired. Identity (IP/UA/cookies)
	 * is read server-side; tokens never leave PHP. Purchase is rejected
	 * here by the allowlist even if a tampered client asks for it.
	 */
	public static function ajax_event(): void {
		check_ajax_referer( 'ecomate_companion_event' );
		if ( ! self::server_direct_enabled() ) {
			wp_send_json_success( array( 'accepted' => false ) );
		}
		// phpcs:disable WordPress.Security.NonceVerification -- check_ajax_referer above.
		$event_name = isset( $_POST['eventName'] ) ? sanitize_key( wp_unslash( $_POST['eventName'] ) ) : '';
		$event_id   = isset( $_POST['eventId'] ) ? sanitize_text_field( wp_unslash( $_POST['eventId'] ) ) : '';
		$raw_custom = isset( $_POST['customData'] ) ? wp_unslash( $_POST['customData'] ) : ''; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput -- JSON decoded + field-sanitized below.
		$ctx_id     = isset( $_POST['ctxId'] ) ? sanitize_text_field( wp_unslash( $_POST['ctxId'] ) ) : '';
		// phpcs:enable
		if ( ! in_array( $event_name, self::EVENTS, true )
			|| 1 !== preg_match( '/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/', $event_id ) ) {
			wp_send_json_error( array( 'message' => 'invalid event' ), 400 );
		}
		$custom = is_string( $raw_custom ) ? json_decode( $raw_custom, true ) : null;
		$custom = is_array( $custom ) ? self::sanitize_custom_data( $custom ) : array();
		$user   = self::user_data();
		$p      = EcoMate_Companion_Config::platforms();
		$sent   = array();

		foreach ( $p['meta'] as $dest ) {
			if ( '' !== $dest['accessToken'] && self::send_meta( $dest, $event_name, $event_id, $custom, $user ) ) {
				$sent[] = 'meta';
			}
		}
		if ( '' !== $p['tiktok']['accessToken']
			&& self::send_tiktok( $p['tiktok'], $event_name, $event_id, $custom, $user ) ) {
			$sent[] = 'tiktok';
		}
		if ( '' !== $p['ga4']['apiSecret'] && ! empty( $p['ga4']['serverEvents'] )
			&& self::send_ga4( $p['ga4'], $event_name, $event_id, $custom, $user, $ctx_id ) ) {
			$sent[] = 'ga4';
		}
		// Google Ads server upload: NOT sent from here, deliberately.
		// EcoMate config supplies no OAuth/developer-token machinery for
		// a direct site-side upload, and routing pre-purchase events via
		// the EcoMate bridge tracking/events endpoint would break the
		// model: that endpoint has no per-provider selector (it forwards
		// to ALL enabled providers through EcoMate's metered pipeline),
		// so it would meter pre-purchase events that must stay direct +
		// unbilled and duplicate the direct Meta/TikTok/GA4 sends.
		// Browser conversion labels fire from tracking.js when EcoMate
		// config supplies per-event labels (currently labels:{}).
		// Needs a Boss decision before any server path is built.
		wp_send_json_success( array( 'accepted' => array() !== $sent, 'sent' => $sent ) );
	}

	/** @param array<string,mixed> $in @return array<string,mixed> */
	private static function sanitize_custom_data( array $in ): array {
		$out = array();
		if ( isset( $in['value'] ) && is_numeric( $in['value'] ) ) {
			$out['value'] = (float) $in['value'];
		}
		foreach ( array( 'currency', 'content_name', 'content_category', 'search_string' ) as $k ) {
			if ( isset( $in[ $k ] ) && is_string( $in[ $k ] ) ) {
				$out[ $k ] = substr( sanitize_text_field( $in[ $k ] ), 0, 256 );
			}
		}
		if ( isset( $in['content_ids'] ) && is_array( $in['content_ids'] ) ) {
			$out['content_ids']  = array_slice(
				array_map(
					static function ( $v ) {
						return substr( sanitize_text_field( (string) $v ), 0, 128 );
					},
					$in['content_ids']
				),
				0,
				100
			);
			$out['content_type'] = 'product';
		}
		if ( isset( $in['contents'] ) && is_array( $in['contents'] ) ) {
			$contents = array();
			foreach ( array_slice( $in['contents'], 0, 100 ) as $row ) {
				if ( is_array( $row ) && isset( $row['id'] ) ) {
					$contents[] = array(
						'id'         => substr( sanitize_text_field( (string) $row['id'] ), 0, 128 ),
						'quantity'   => max( 1, absint( $row['quantity'] ?? 1 ) ),
						'item_price' => isset( $row['item_price'] ) && is_numeric( $row['item_price'] )
							? (float) $row['item_price'] : 0.0,
					);
				}
			}
			if ( array() !== $contents ) {
				$out['contents'] = $contents;
			}
		}
		if ( isset( $in['num_items'] ) && is_numeric( $in['num_items'] ) ) {
			$out['num_items'] = max( 0, (int) $in['num_items'] );
		}
		return $out;
	}

	/** Shopper identity + attribution read server-side (never trusted from JS). */
	public static function user_data(): array {
		// phpcs:disable WordPress.Security.ValidatedSanitizedInput -- sanitized per field.
		$ua       = isset( $_SERVER['HTTP_USER_AGENT'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_USER_AGENT'] ) ) : '';
		$referrer = isset( $_SERVER['HTTP_REFERER'] ) ? esc_url_raw( wp_unslash( $_SERVER['HTTP_REFERER'] ) ) : '';
		// phpcs:enable
		$data = array(
			'ip'        => EcoMate_Companion_Checkout_Guard::client_ip(),
			'userAgent' => substr( $ua, 0, 512 ),
			'url'       => $referrer,
		);
		foreach ( array( '_fbp' => 'fbp', '_fbc' => 'fbc', '_ttp' => 'ttp', '_ga' => 'ga' ) as $cookie => $key ) {
			if ( isset( $_COOKIE[ $cookie ] ) ) {
				$data[ $key ] = substr( sanitize_text_field( wp_unslash( $_COOKIE[ $cookie ] ) ), 0, 512 );
			}
		}
		return array_merge( $data, self::attribution() );
	}

	/**
	 * Attribution captured at checkout: platform click ids from cookies
	 * (set by the pixels / tracking.js landing capture) + UTM/session
	 * from the first-party ecomate_attr cookie. Travels with the order
	 * to EcoMate; EcoMate's Purchase uses it for match quality.
	 *
	 * @return array<string,string>
	 */
	public static function attribution(): array {
		$out = array();
		// phpcs:disable WordPress.Security.ValidatedSanitizedInput -- sanitized per field.
		foreach ( array( '_fbp' => 'fbp', '_fbc' => 'fbc', '_ttp' => 'ttp' ) as $cookie => $key ) {
			if ( isset( $_COOKIE[ $cookie ] ) && '' !== $_COOKIE[ $cookie ] ) {
				$out[ $key ] = substr( sanitize_text_field( wp_unslash( $_COOKIE[ $cookie ] ) ), 0, 512 );
			}
		}
		if ( isset( $_COOKIE['ecomate_attr'] ) ) {
			$raw  = sanitize_text_field( wp_unslash( $_COOKIE['ecomate_attr'] ) );
			$attr = json_decode( (string) base64_decode( $raw, true ), true ); // phpcs:ignore WordPress.PHP.DiscouragedPHPFunctions.obfuscation_base64_decode -- own first-party cookie encoding.
			if ( is_array( $attr ) ) {
				foreach ( array( 'fbclid', 'ttclid', 'gclid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'session_id', 'landing_page', 'referrer' ) as $k ) {
					if ( isset( $attr[ $k ] ) && is_string( $attr[ $k ] ) && '' !== $attr[ $k ] ) {
						$out[ $k ] = substr( sanitize_text_field( $attr[ $k ] ), 0, 512 );
					}
				}
			}
		}
		// phpcs:enable
		// Synthesize fbc from fbclid when the pixel cookie is missing
		// (ad-blocked pixel still leaves the click id in the URL cookie).
		if ( empty( $out['fbc'] ) && ! empty( $out['fbclid'] ) ) {
			$out['fbc'] = 'fb.1.' . time() . '.' . $out['fbclid'];
		}
		return $out;
	}

	/**
	 * Attach attribution to the Woo order as meta so it travels with
	 * the order sent to EcoMate. Idempotent: first capture wins.
	 *
	 * @param mixed $order WC_Order.
	 */
	public static function attach_attribution( $order ): void {
		if ( ! is_object( $order ) || ! method_exists( $order, 'update_meta_data' ) ) {
			return;
		}
		if ( '' !== (string) $order->get_meta( '_ecomate_attribution' ) ) {
			return;
		}
		$attr = self::attribution();
		if ( array() === $attr ) {
			return; // No attribution: EcoMate creates no intake unit.
		}
		$attr['captured_at'] = gmdate( 'c' );
		$attr['source']      = 'woocommerce_companion';
		$order->update_meta_data( '_ecomate_attribution', wp_json_encode( $attr ) );
		foreach ( array( 'fbp', 'fbc', 'ttclid', 'gclid' ) as $k ) {
			if ( ! empty( $attr[ $k ] ) ) {
				$order->update_meta_data( '_ecomate_' . $k, $attr[ $k ] );
			}
		}
	}

	/**
	 * Order placed: attribution fallback + close incomplete lead.
	 * NO Purchase event here — EcoMate sends Purchase alone.
	 *
	 * @param int|object $order_or_id Hook argument.
	 */
	public static function order_placed( $order_or_id ): void {
		if ( ! function_exists( 'wc_get_order' ) ) {
			return;
		}
		$order = is_object( $order_or_id ) ? $order_or_id : wc_get_order( absint( $order_or_id ) );
		if ( ! $order ) {
			return;
		}
		if ( '' === (string) $order->get_meta( '_ecomate_attribution' ) ) {
			self::attach_attribution( $order );
			$order->save();
		}
		if ( EcoMate_Companion_Settings::is_connected_configured() ) {
			EcoMate_Companion_Api_Client::incomplete_order(
				array(
					'action'          => 'complete',
					'phone'           => (string) $order->get_billing_phone(),
					'externalOrderId' => (string) $order->get_id(),
				),
				false
			);
		}
	}

	// ---- Direct platform sends (tenant token, site-side) ----

	private static function post_json( string $url, array $payload, array $headers = array() ): bool {
		$response = wp_remote_post(
			$url,
			array(
				'timeout'   => 3,
				'sslverify' => true,
				'headers'   => array_merge( array( 'Content-Type' => 'application/json' ), $headers ),
				'body'      => wp_json_encode( $payload ),
			)
		);
		if ( is_wp_error( $response ) ) {
			return false;
		}
		$code = wp_remote_retrieve_response_code( $response );
		return $code >= 200 && $code < 300;
	}

	/** @param array<string,string> $dest @param array<string,mixed> $custom @param array<string,mixed> $user */
	private static function send_meta( array $dest, string $event, string $event_id, array $custom, array $user ): bool {
		$user_data = array_filter(
			array(
				'client_ip_address' => $user['ip'] ?? '',
				'client_user_agent' => $user['userAgent'] ?? '',
				'fbp'               => $user['fbp'] ?? '',
				'fbc'               => $user['fbc'] ?? '',
			)
		);
		$payload   = array(
			'data'         => array(
				array(
					'event_name'       => self::META_EVENT_NAMES[ $event ],
					'event_time'       => time(),
					'event_id'         => $event_id,
					'action_source'    => 'website',
					'event_source_url' => $user['url'] ?? home_url(),
					'user_data'        => $user_data,
					'custom_data'      => $custom,
				),
			),
			'access_token' => $dest['accessToken'],
		);
		if ( '' !== $dest['testEventCode'] ) {
			$payload['test_event_code'] = $dest['testEventCode'];
		}
		/**
		 * Graph API version for direct CAPI sends; EcoMate config token
		 * rotation propagates without touching the site.
		 */
		$version = (string) apply_filters( 'ecomate_companion_meta_graph_version', 'v21.0' );
		return self::post_json(
			'https://graph.facebook.com/' . $version . '/' . rawurlencode( $dest['pixelId'] ) . '/events',
			$payload
		);
	}

	/** @param array<string,string> $tiktok @param array<string,mixed> $custom @param array<string,mixed> $user */
	private static function send_tiktok( array $tiktok, string $event, string $event_id, array $custom, array $user ): bool {
		$contents = array();
		foreach ( (array) ( $custom['contents'] ?? array() ) as $row ) {
			$contents[] = array(
				'content_id' => $row['id'],
				'quantity'   => $row['quantity'],
				'price'      => $row['item_price'] ?? 0,
			);
		}
		if ( array() === $contents && ! empty( $custom['content_ids'] ) ) {
			foreach ( $custom['content_ids'] as $id ) {
				$contents[] = array( 'content_id' => $id, 'quantity' => 1 );
			}
		}
		$properties = array_filter(
			array(
				'contents'     => $contents,
				'content_type' => 'product',
				'value'        => $custom['value'] ?? null,
				'currency'     => $custom['currency'] ?? null,
				'search_string' => $custom['search_string'] ?? null,
			),
			static function ( $v ) {
				return null !== $v && array() !== $v;
			}
		);
		return self::post_json(
			'https://business-api.tiktok.com/open_api/v1.3/event/track/',
			array(
				'event_source'    => 'web',
				'event_source_id' => $tiktok['pixelCode'],
				'data'            => array(
					array(
						'event'      => self::TIKTOK_EVENT_NAMES[ $event ],
						'event_time' => time(),
						'event_id'   => $event_id,
						'user'       => array_filter(
							array(
								'ip'         => $user['ip'] ?? '',
								'user_agent' => $user['userAgent'] ?? '',
								'ttclid'     => $user['ttclid'] ?? '',
								'ttp'        => $user['ttp'] ?? '',
							)
						),
						'page'       => array( 'url' => $user['url'] ?? home_url() ),
						'properties' => $properties,
					),
				),
			),
			array( 'Access-Token' => $tiktok['accessToken'] )
		);
	}

	/** @param array<string,mixed> $ga4 @param array<string,mixed> $custom @param array<string,mixed> $user */
	private static function send_ga4( array $ga4, string $event, string $event_id, array $custom, array $user, string $ctx_id ): bool {
		// client_id from the _ga cookie (GA1.1.<id>.<ts>), else journey ctx.
		$client_id = '';
		if ( ! empty( $user['ga'] ) && 1 === preg_match( '/^GA\d+\.\d+\.(.+)$/', (string) $user['ga'], $m ) ) {
			$client_id = $m[1];
		}
		if ( '' === $client_id ) {
			$client_id = '' !== $ctx_id ? $ctx_id : 'ecomate-anon';
		}
		$items = array();
		foreach ( (array) ( $custom['contents'] ?? array() ) as $row ) {
			$items[] = array(
				'item_id'  => $row['id'],
				'quantity' => $row['quantity'],
				'price'    => $row['item_price'] ?? 0,
			);
		}
		if ( array() === $items && ! empty( $custom['content_ids'] ) ) {
			foreach ( $custom['content_ids'] as $id ) {
				$items[] = array( 'item_id' => $id, 'quantity' => 1 );
			}
		}
		$params = array_filter(
			array(
				// GA4 has no browser/server dedup, so this MP send is
				// the ONLY GA4 copy: enqueue() sets ga4ServerEvents and
				// tracking.js suppresses its browser GA4 events then.
				// Shared event_id is carried for reporting joins.
				'event_id'      => $event_id,
				'value'         => $custom['value'] ?? null,
				'currency'      => $custom['currency'] ?? null,
				'items'         => $items,
				'search_term'   => $custom['search_string'] ?? null,
				'page_location' => $user['url'] ?? home_url(),
			),
			static function ( $v ) {
				return null !== $v && array() !== $v;
			}
		);
		$url = 'https://www.google-analytics.com/mp/collect?measurement_id='
			. rawurlencode( (string) $ga4['measurementId'] )
			. '&api_secret=' . rawurlencode( (string) $ga4['apiSecret'] );
		return self::post_json(
			$url,
			array(
				'client_id' => $client_id,
				'events'    => array(
					array(
						'name'   => self::GA4_EVENT_NAMES[ $event ],
						'params' => $params,
					),
				),
			)
		);
	}

	/**
	 * Known duplicate-pixel plugins active on this site. Duplicate
	 * sources double-count pre-purchase events and can fire a Purchase
	 * outside EcoMate's control — warn in admin, never silently coexist.
	 *
	 * @return string[] Human-readable plugin names found active.
	 */
	public static function duplicate_pixel_plugins(): array {
		$known = array(
			'facebook-for-woocommerce'                => 'Meta for WooCommerce (Facebook)',
			'pixel-caffeine'                          => 'Pixel Caffeine',
			'pixelyoursite'                           => 'PixelYourSite',
			'tiktok-for-woocommerce'                  => 'TikTok for WooCommerce',
			'woocommerce-google-analytics-integration' => 'Google Analytics for WooCommerce',
			'google-analytics-for-wordpress'          => 'MonsterInsights',
			'google-site-kit'                         => 'Site Kit by Google',
			'duracelltomi-google-tag-manager'         => 'GTM4WP (Google Tag Manager)',
			'gtm4wp'                                  => 'GTM4WP (Google Tag Manager)',
			'conversios'                              => 'Conversios',
			'analytify'                               => 'Analytify',
		);
		$found = array();
		// Site-active + network-activated (multisite) plugins both count.
		$active = (array) get_option( 'active_plugins', array() );
		$sitewide = get_site_option( 'active_sitewide_plugins', array() );
		if ( is_array( $sitewide ) ) {
			$active = array_merge( $active, array_keys( $sitewide ) );
		}
		foreach ( $active as $plugin_file ) {
			$slug = dirname( (string) $plugin_file );
			if ( isset( $known[ $slug ] ) ) {
				$found[] = $known[ $slug ];
			}
		}
		return array_values( array_unique( $found ) );
	}
}
