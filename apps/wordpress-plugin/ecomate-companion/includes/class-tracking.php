<?php
/**
 * Tracking: browser pixels + signed server-event mirror (Phase 2 wired).
 *
 * Platforms come from synced EcoMate config when connected (entitlement
 * decides; local ids cannot bypass), else locally entered ids.
 * Browser events: PageView, ViewContent, AddToCart, InitiateCheckout,
 * Search, Purchase (Meta/TikTok/GA4 as applicable; Clarity browser-only).
 * Server mirror: the same events relay through WP AJAX (nonce-checked)
 * and are signed server-side to POST /store-bridge/v1/tracking/events
 * with the SAME deterministic eventId the browser fired — Meta/TikTok
 * dedup on event_name+event_id. Purchase is sent server-side from the
 * order itself (not the browser), and the ack's canonical eventId
 * (purchase_{ecomateOrderId}) is stored on the order so the thank-you
 * browser Purchase adopts it and dedups against both the server event
 * and EcoMate's ingest-side capture.
 *
 * Opt-out cookie ecomate_tracking_optout suppresses injection and is
 * forwarded as consent on server events. No secret reaches the page.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Tracking {

	/** @var array<string,mixed>|null Purchase payload for thank-you page. */
	private static ?array $purchase = null;

	private const SERVER_EVENTS = array(
		'page_view',
		'view_content',
		'add_to_cart',
		'initiate_checkout',
		'search',
		'lead',
	);

	public static function init(): void {
		add_action( 'wp_enqueue_scripts', array( __CLASS__, 'enqueue' ) );
		add_action( 'template_redirect', array( __CLASS__, 'maybe_capture_purchase' ) );
		add_action( 'wp_ajax_ecomate_companion_event', array( __CLASS__, 'ajax_event' ) );
		add_action( 'wp_ajax_nopriv_ecomate_companion_event', array( __CLASS__, 'ajax_event' ) );
		// Server Purchase from the order (classic + block stacks).
		add_action( 'woocommerce_checkout_order_processed', array( __CLASS__, 'server_purchase' ), 20, 1 );
		add_action( 'woocommerce_store_api_checkout_order_processed', array( __CLASS__, 'server_purchase' ), 20, 1 );
	}

	private static function opted_out(): bool {
		return isset( $_COOKIE['ecomate_tracking_optout'] );
	}

	private static function server_mirror_enabled(): bool {
		$s = EcoMate_Companion_Settings::get();
		return ! empty( $s['server_tracking_enabled'] )
			&& EcoMate_Companion_Settings::is_connected_configured()
			&& ! self::opted_out();
	}

	/** Content id: SKU when set (catalog parity), else product id. */
	private static function content_id( $product ): string {
		if ( is_object( $product ) && method_exists( $product, 'get_sku' ) ) {
			$sku = (string) $product->get_sku();
			if ( '' !== $sku ) {
				return $sku;
			}
		}
		return is_object( $product ) && method_exists( $product, 'get_id' )
			? (string) $product->get_id()
			: '';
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
					'id'       => $id,
					'quantity' => (int) ( $item['quantity'] ?? 1 ),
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

	/** Runs before wp_enqueue_scripts so the payload reaches the page. */
	public static function maybe_capture_purchase(): void {
		if ( ! function_exists( 'is_order_received_page' ) || ! is_order_received_page() ) {
			return;
		}
		global $wp;
		$order_id = isset( $wp->query_vars['order-received'] ) ? absint( $wp->query_vars['order-received'] ) : 0;
		// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- WooCommerce order key check below.
		$key = isset( $_GET['key'] ) ? sanitize_text_field( wp_unslash( $_GET['key'] ) ) : '';
		if ( $order_id > 0 && '' !== $key ) {
			self::capture_purchase( $order_id, $key );
		}
	}

	private static function capture_purchase( int $order_id, string $key ): void {
		if ( ! function_exists( 'wc_get_order' ) ) {
			return;
		}
		$order = wc_get_order( $order_id );
		if ( ! $order || ! hash_equals( (string) $order->get_order_key(), $key ) ) {
			return;
		}
		$ids = array();
		foreach ( $order->get_items() as $item ) {
			$product = method_exists( $item, 'get_product' ) ? $item->get_product() : null;
			$ids[]   = $product ? self::content_id( $product ) : (string) $item->get_product_id();
		}
		// Adopt the canonical server eventId when the ack already stored
		// it — browser and server Purchase then share one id (dedup).
		$canonical = (string) $order->get_meta( '_ecomate_canonical_event_id' );
		self::$purchase = array(
			'event_id'    => '' !== $canonical ? $canonical : 'purchase_woo_' . $order->get_id(),
			'order_id'    => (string) $order->get_id(),
			'value'       => (float) $order->get_total(),
			'currency'    => $order->get_currency(),
			'content_ids' => array_values( array_filter( $ids ) ),
		);
	}

	public static function enqueue(): void {
		if ( is_admin() || self::opted_out() ) {
			return;
		}
		/**
		 * Consent gate: return false to suppress all pixels until consent.
		 * Integrate with the site's CMP here.
		 */
		if ( ! apply_filters( 'ecomate_companion_tracking_allowed', true ) ) {
			return;
		}
		$p      = EcoMate_Companion_Config::platforms();
		$config = array(
			'metaPixelIds' => $p['meta'],
			'tiktokPixelId' => $p['tiktok'],
			'ga4Id'         => $p['ga4'],
			'clarityId'     => $p['clarity'],
			'purchase'      => self::$purchase,
			'context'       => self::page_context(),
			'serverMirror'  => self::server_mirror_enabled(),
			'ajaxUrl'       => admin_url( 'admin-ajax.php' ),
			'nonce'         => wp_create_nonce( 'ecomate_companion_event' ),
		);
		if ( array() === $config['metaPixelIds'] && '' === $config['tiktokPixelId']
			&& '' === $config['ga4Id'] && '' === $config['clarityId']
			&& ! $config['serverMirror'] ) {
			return; // Nothing configured/entitled: inject nothing.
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
	 * Browser → WP AJAX → signed EcoMate server event. The browser
	 * supplies only event facts; identity (IP/UA/cookies) is read
	 * server-side, and the bridge secret never leaves PHP.
	 */
	public static function ajax_event(): void {
		check_ajax_referer( 'ecomate_companion_event' );
		if ( ! self::server_mirror_enabled() ) {
			wp_send_json_success( array( 'accepted' => false ) );
		}
		// phpcs:disable WordPress.Security.NonceVerification -- check_ajax_referer above.
		$event_name = isset( $_POST['eventName'] ) ? sanitize_key( wp_unslash( $_POST['eventName'] ) ) : '';
		$event_id   = isset( $_POST['eventId'] ) ? sanitize_text_field( wp_unslash( $_POST['eventId'] ) ) : '';
		$raw_custom = isset( $_POST['customData'] ) ? wp_unslash( $_POST['customData'] ) : ''; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput -- JSON decoded + field-sanitized below.
		$ctx_id     = isset( $_POST['ctxId'] ) ? sanitize_text_field( wp_unslash( $_POST['ctxId'] ) ) : '';
		// phpcs:enable
		if ( ! in_array( $event_name, self::SERVER_EVENTS, true )
			|| 1 !== preg_match( '/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/', $event_id ) ) {
			wp_send_json_error( array( 'message' => 'invalid event' ), 400 );
		}
		$custom = is_string( $raw_custom ) ? json_decode( $raw_custom, true ) : null;
		$custom = is_array( $custom ) ? self::sanitize_custom_data( $custom ) : array();

		$ack = EcoMate_Companion_Api_Client::tracking_event(
			array(
				'eventName'  => $event_name,
				'eventId'    => $event_id,
				'eventTime'  => time(),
				'ctxId'      => substr( $ctx_id, 0, 128 ),
				'customData' => $custom,
				'userData'   => self::user_data(),
				'consent'    => array( 'trackingOptOut' => self::opted_out() ),
			)
		);
		wp_send_json_success( array( 'accepted' => null !== $ack && ! empty( $ack['accepted'] ) ) );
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
			$out['content_ids'] = array_slice(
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
						'id'       => substr( sanitize_text_field( (string) $row['id'] ), 0, 128 ),
						'quantity' => max( 1, absint( $row['quantity'] ?? 1 ) ),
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

	/** Shopper identity read server-side (never trusted from JS). */
	private static function user_data(): array {
		// phpcs:disable WordPress.Security.ValidatedSanitizedInput -- sanitized per field.
		$ua       = isset( $_SERVER['HTTP_USER_AGENT'] ) ? sanitize_text_field( wp_unslash( $_SERVER['HTTP_USER_AGENT'] ) ) : '';
		$referrer = isset( $_SERVER['HTTP_REFERER'] ) ? esc_url_raw( wp_unslash( $_SERVER['HTTP_REFERER'] ) ) : '';
		// phpcs:enable
		$data = array(
			'ip'        => EcoMate_Companion_Checkout_Guard::client_ip(),
			'userAgent' => substr( $ua, 0, 512 ),
			'url'       => $referrer,
		);
		foreach ( array( '_fbp' => 'fbp', '_fbc' => 'fbc', '_ttp' => 'ttclid' ) as $cookie => $key ) {
			if ( isset( $_COOKIE[ $cookie ] ) ) {
				$data[ $key ] = substr( sanitize_text_field( wp_unslash( $_COOKIE[ $cookie ] ) ), 0, 512 );
			}
		}
		return $data;
	}

	/**
	 * Server Purchase from the placed order + incomplete-lead close.
	 * Runs once per order (meta guard); BR-24 gating is server-side in
	 * EcoMate — a disabled ack is stored so we never retry-storm.
	 *
	 * @param int|WC_Order $order_or_id Hook argument (id classic, object block).
	 */
	public static function server_purchase( $order_or_id ): void {
		if ( ! function_exists( 'wc_get_order' ) ) {
			return;
		}
		$order = is_object( $order_or_id ) ? $order_or_id : wc_get_order( absint( $order_or_id ) );
		if ( ! $order || '' !== (string) $order->get_meta( '_ecomate_purchase_sent' ) ) {
			return;
		}
		$order->update_meta_data( '_ecomate_purchase_sent', (string) time() );
		$order->save();

		// Close any incomplete-checkout lead for this shopper (Jannat
		// completion notify) — fire-and-forget, never blocks checkout.
		EcoMate_Companion_Api_Client::incomplete_order(
			array(
				'action'          => 'complete',
				'phone'           => (string) $order->get_billing_phone(),
				'externalOrderId' => (string) $order->get_id(),
			),
			false
		);

		if ( ! self::server_mirror_enabled() ) {
			return;
		}
		$ids      = array();
		$contents = array();
		foreach ( $order->get_items() as $item ) {
			$product    = method_exists( $item, 'get_product' ) ? $item->get_product() : null;
			$id         = $product ? self::content_id( $product ) : (string) $item->get_product_id();
			$ids[]      = $id;
			$contents[] = array(
				'id'         => $id,
				'quantity'   => (int) $item->get_quantity(),
				'item_price' => (float) $item->get_subtotal() / max( 1, (int) $item->get_quantity() ),
				'name'       => $item->get_name(),
			);
		}
		$user            = self::user_data();
		$user['email']   = (string) $order->get_billing_email();
		$user['phone']   = (string) $order->get_billing_phone();
		$user['firstName'] = (string) $order->get_billing_first_name();
		$user['lastName']  = (string) $order->get_billing_last_name();
		$user['city']      = (string) $order->get_billing_city();
		$user['state']     = (string) $order->get_billing_state();
		$user['country']   = (string) $order->get_billing_country();
		$user['zip']       = (string) $order->get_billing_postcode();

		$ack = EcoMate_Companion_Api_Client::tracking_event(
			array(
				'eventName'       => 'purchase',
				'eventId'         => 'purchase_woo_' . $order->get_id(),
				'eventTime'       => time(),
				'externalOrderId' => (string) $order->get_id(),
				'customData'      => array(
					'value'        => (float) $order->get_total(),
					'currency'     => $order->get_currency(),
					'content_ids'  => array_values( array_filter( $ids ) ),
					'content_type' => 'product',
					'contents'     => $contents,
					'num_items'    => (int) $order->get_item_count(),
					'order_id'     => (string) $order->get_id(),
				),
				'userData'        => $user,
				'consent'         => array( 'trackingOptOut' => self::opted_out() ),
			)
		);
		// Canonical id adoption: thank-you browser Purchase reuses it.
		if ( null !== $ack && ! empty( $ack['eventId'] ) && is_string( $ack['eventId'] ) ) {
			$order->update_meta_data( '_ecomate_canonical_event_id', sanitize_text_field( $ack['eventId'] ) );
			$order->save();
		}
	}
}
