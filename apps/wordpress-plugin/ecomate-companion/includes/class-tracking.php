<?php
/**
 * Browser tracking injection (Meta / TikTok / GA4 / Microsoft Clarity).
 *
 * Only public pixel IDs entered in settings are injected — no secret ever
 * reaches the page. Server-side event mirroring into EcoMate is NOT done
 * here: EcoMate's current /api/tracking/* endpoints resolve the tenant from
 * the request Host, so an external WordPress site cannot use them safely.
 * That needs a signed store-bridge tracking endpoint (see plugin README /
 * EcoMate plan, Phase 2) — this class deliberately does not fake it.
 *
 * Honors the same opt-out cookie as the EcoMate storefront
 * (ecomate_tracking_optout): if present, nothing is injected.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Tracking {

	/** @var array<string,mixed>|null Purchase payload captured on thank-you. */
	private static ?array $purchase = null;

	public static function init(): void {
		add_action( 'wp_enqueue_scripts', array( __CLASS__, 'enqueue' ) );
		add_action( 'template_redirect', array( __CLASS__, 'maybe_capture_purchase' ) );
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
			$ids[] = (string) $item->get_product_id();
		}
		self::$purchase = array(
			// Deterministic ID so a future server event can dedup against it.
			'event_id'    => 'purchase_woo_' . $order->get_id(),
			'value'       => (float) $order->get_total(),
			'currency'    => $order->get_currency(),
			'content_ids' => $ids,
		);
	}

	public static function enqueue(): void {
		if ( is_admin() || isset( $_COOKIE['ecomate_tracking_optout'] ) ) {
			return;
		}
		$s      = EcoMate_Companion_Settings::get();
		$config = array(
			'metaPixelId'     => (string) $s['meta_pixel_id'],
			'tiktokPixelId'   => (string) $s['tiktok_pixel_id'],
			'ga4Id'           => (string) $s['ga4_measurement_id'],
			'clarityId'       => (string) $s['clarity_project_id'],
			'purchase'        => self::$purchase,
			'isProduct'       => function_exists( 'is_product' ) && is_product(),
			'isCheckout'      => function_exists( 'is_checkout' ) && is_checkout() && ! ( function_exists( 'is_order_received_page' ) && is_order_received_page() ),
		);
		if ( '' === $config['metaPixelId'] && '' === $config['tiktokPixelId'] && '' === $config['ga4Id'] && '' === $config['clarityId'] ) {
			return; // Nothing configured: inject nothing.
		}
		/**
		 * Consent gate: return false to suppress all pixels until consent.
		 * Integrate with the site's CMP here.
		 */
		if ( ! apply_filters( 'ecomate_companion_tracking_allowed', true ) ) {
			return;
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
}
