<?php
/**
 * Checkout-page shopper features (Jannat Fashion / WooMate patterns,
 * adapted to the signed bridge — the bridge secret never reaches the
 * browser, unlike Jannat's localized api_key):
 *  - Phone-blur restriction pre-check: early, friendly refusal before
 *    submit (server checkout guard remains the authority).
 *  - Incomplete-checkout capture: once a valid BD phone is typed, the
 *    checkout facts relay through WP AJAX into EcoMate's CheckoutLead
 *    queue. Cart items are read server-side from the Woo cart, never
 *    trusted from JS. Capture never creates a Woo order (no autosave
 *    order pollution / duplicate-order risk in the merchant's WP list;
 *    the lead lives in EcoMate where follow-up happens).
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Checkout_Features {

	public static function init(): void {
		add_action( 'wp_enqueue_scripts', array( __CLASS__, 'enqueue' ) );
		add_action( 'wp_ajax_ecomate_companion_precheck', array( __CLASS__, 'ajax_precheck' ) );
		add_action( 'wp_ajax_nopriv_ecomate_companion_precheck', array( __CLASS__, 'ajax_precheck' ) );
		add_action( 'wp_ajax_ecomate_companion_incomplete', array( __CLASS__, 'ajax_incomplete' ) );
		add_action( 'wp_ajax_nopriv_ecomate_companion_incomplete', array( __CLASS__, 'ajax_incomplete' ) );
	}

	public static function incomplete_enabled(): bool {
		return EcoMate_Companion_Config::feature_enabled( 'incompleteCapture', 'incomplete_enabled' )
			&& EcoMate_Companion_Settings::is_connected_configured();
	}

	public static function enqueue(): void {
		if ( is_admin() || ! function_exists( 'is_checkout' ) || ! is_checkout() ) {
			return;
		}
		if ( function_exists( 'is_order_received_page' ) && is_order_received_page() ) {
			return;
		}
		$restriction = EcoMate_Companion_Config::order_restriction();
		wp_enqueue_script(
			'ecomate-companion-checkout',
			ECOMATE_COMPANION_URL . 'assets/js/checkout.js',
			array(),
			ECOMATE_COMPANION_VERSION,
			true
		);
		wp_add_inline_script(
			'ecomate-companion-checkout',
			'window.EcoMateCompanionCheckout = ' . wp_json_encode(
				array(
					'ajaxUrl'           => admin_url( 'admin-ajax.php' ),
					'nonce'             => wp_create_nonce( 'ecomate_companion_checkout' ),
					'phoneValidation'   => EcoMate_Companion_Checkout_Guard::phone_validation_enabled(),
					'precheck'          => ! empty( $restriction['enabled'] )
						|| ! empty( EcoMate_Companion_Settings::get()['block_check_enabled'] ),
					'incompleteCapture' => self::incomplete_enabled(),
				)
			) . ';',
			'before'
		);
	}

	/** Early restriction verdict for the typed phone (advisory only). */
	public static function ajax_precheck(): void {
		check_ajax_referer( 'ecomate_companion_checkout' );
		// phpcs:ignore WordPress.Security.NonceVerification -- check_ajax_referer above.
		$phone = isset( $_POST['phone'] ) ? sanitize_text_field( wp_unslash( $_POST['phone'] ) ) : '';
		if ( '' === trim( $phone ) || ! EcoMate_Companion_Phone::is_valid( $phone ) ) {
			wp_send_json_success( array( 'allowed' => true ) );
		}
		$reason = EcoMate_Companion_Checkout_Guard::refusal_reason( $phone );
		wp_send_json_success(
			array(
				'allowed' => '' === $reason,
				'message' => $reason,
			)
		);
	}

	/** Relay one incomplete-checkout snapshot to EcoMate. */
	public static function ajax_incomplete(): void {
		check_ajax_referer( 'ecomate_companion_checkout' );
		if ( ! self::incomplete_enabled() ) {
			wp_send_json_success( array( 'accepted' => false ) );
		}
		// phpcs:disable WordPress.Security.NonceVerification -- check_ajax_referer above.
		$get = static function ( string $key ): string {
			return isset( $_POST[ $key ] ) ? sanitize_text_field( wp_unslash( $_POST[ $key ] ) ) : '';
		};
		$phone = $get( 'phone' );
		if ( ! EcoMate_Companion_Phone::is_valid( $phone ) ) {
			wp_send_json_success( array( 'accepted' => false ) );
		}
		$items = array();
		if ( function_exists( 'WC' ) && WC()->cart ) {
			foreach ( WC()->cart->get_cart() as $item ) {
				$product = $item['data'] ?? null;
				$items[] = array(
					'id'       => $product && method_exists( $product, 'get_id' ) ? (string) $product->get_id() : '',
					'sku'      => $product && method_exists( $product, 'get_sku' ) ? (string) $product->get_sku() : '',
					'name'     => $product && method_exists( $product, 'get_name' ) ? (string) $product->get_name() : '',
					'price'    => $product && method_exists( $product, 'get_price' ) ? (float) $product->get_price() : 0,
					'quantity' => (int) ( $item['quantity'] ?? 1 ),
				);
			}
		}
		$ack = EcoMate_Companion_Api_Client::incomplete_order(
			array(
				'action'      => 'capture',
				'phone'       => EcoMate_Companion_Phone::canonical( $phone ),
				'fingerprint' => substr( $get( 'fingerprint' ), 0, 128 ),
				'name'        => trim( $get( 'firstName' ) . ' ' . $get( 'lastName' ) ),
				'email'       => sanitize_email( $get( 'email' ) ),
				'address'     => array(
					'line1'    => $get( 'address1' ),
					'line2'    => $get( 'address2' ),
					'city'     => $get( 'city' ),
					'district' => $get( 'state' ),
					'postcode' => $get( 'postcode' ),
					'country'  => $get( 'country' ),
				),
				'items'       => $items,
				'url'         => esc_url_raw( $get( 'url' ) ),
				'attribution' => EcoMate_Companion_Tracking::attribution(),
			)
		);
		// phpcs:enable
		wp_send_json_success( array( 'accepted' => null !== $ack && ! empty( $ack['accepted'] ) ) );
	}
}
