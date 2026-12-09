<?php
/**
 * Checkout guard: phone/IP block check + local order restrictions.
 *
 * Both checkout stacks are covered — they do NOT share hooks:
 *  - Classic shortcode checkout: `woocommerce_checkout_process`
 *    (validation; wc_add_notice(..., 'error') stops the order).
 *  - Block checkout / Store API: `woocommerce_store_api_checkout_update_order_from_request`
 *    (throwing RouteException stops the order with a shopper-visible error).
 *
 * Order reads use WooCommerce CRUD only (wc_get_orders) — HPOS-safe.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Checkout_Guard {

	public static function init(): void {
		add_action( 'woocommerce_checkout_process', array( __CLASS__, 'classic_checkout' ) );
		add_action( 'woocommerce_store_api_checkout_update_order_from_request', array( __CLASS__, 'block_checkout' ), 10, 2 );
	}

	/** Client IP: REMOTE_ADDR only by default (proxy headers are spoofable). */
	public static function client_ip(): string {
		// phpcs:ignore WordPress.Security.ValidatedSanitizedInput -- sanitized below.
		$ip = isset( $_SERVER['REMOTE_ADDR'] ) ? sanitize_text_field( wp_unslash( $_SERVER['REMOTE_ADDR'] ) ) : '';
		/**
		 * Sites behind a trusted reverse proxy/CDN may return the real
		 * client IP here (e.g. from CF-Connecting-IP) — only when the proxy
		 * is guaranteed to overwrite that header.
		 */
		$ip = (string) apply_filters( 'ecomate_companion_client_ip', $ip );
		return filter_var( $ip, FILTER_VALIDATE_IP ) ? $ip : '';
	}

	private static function block_message(): string {
		$s = EcoMate_Companion_Settings::get();
		return '' !== $s['block_message']
			? (string) $s['block_message']
			: __( 'Sorry, we cannot accept this order right now. Please contact us for help.', 'ecomate-companion' );
	}

	/**
	 * Shared decision. Returns an error message to refuse the order, or ''
	 * to allow it.
	 */
	private static function refusal_reason( string $phone, string $payment_method, float $total ): string {
		$s = EcoMate_Companion_Settings::get();

		// Local restriction 1: COD ceiling (fake-order exposure cap).
		if ( (float) $s['cod_max_amount'] > 0 && 'cod' === $payment_method && $total > (float) $s['cod_max_amount'] ) {
			return __( 'Cash on delivery is not available for orders of this amount. Please choose another payment method or contact us.', 'ecomate-companion' );
		}

		// Local restriction 2: repeat orders from one phone in a window.
		if ( (int) $s['repeat_max_orders'] > 0 && '' !== $phone && function_exists( 'wc_get_orders' ) ) {
			$since  = time() - ( (int) $s['repeat_window_minutes'] * MINUTE_IN_SECONDS );
			$orders = wc_get_orders(
				array(
					'billing_phone' => $phone,
					'date_created'  => '>=' . $since,
					'status'        => array( 'pending', 'processing', 'on-hold', 'completed' ),
					'limit'         => (int) $s['repeat_max_orders'],
					'return'        => 'ids',
				)
			);
			if ( count( $orders ) >= (int) $s['repeat_max_orders'] ) {
				return __( 'Too many recent orders from this phone number. Please wait a while or contact us.', 'ecomate-companion' );
			}
		}

		// EcoMate block check (phone / IP / suspended account).
		if ( ! empty( $s['block_check_enabled'] ) && EcoMate_Companion_Settings::is_connected_configured() ) {
			$result = EcoMate_Companion_Api_Client::contact_check( $phone, self::client_ip() );
			if ( null === $result ) {
				// EcoMate unreachable / rejected: merchant's chosen posture.
				return 'closed' === $s['fail_mode'] ? self::block_message() : '';
			}
			if ( $result['blocked'] ) {
				return self::block_message();
			}
		}

		return '';
	}

	/** Classic shortcode checkout validation. */
	public static function classic_checkout(): void {
		if ( ! function_exists( 'WC' ) || ! WC()->cart ) {
			return;
		}
		// phpcs:disable WordPress.Security.NonceVerification -- WooCommerce verifies its own checkout nonce before this hook.
		$phone   = isset( $_POST['billing_phone'] ) ? sanitize_text_field( wp_unslash( $_POST['billing_phone'] ) ) : '';
		$payment = isset( $_POST['payment_method'] ) ? sanitize_key( wp_unslash( $_POST['payment_method'] ) ) : '';
		// phpcs:enable
		$reason = self::refusal_reason( $phone, $payment, (float) WC()->cart->get_total( 'edit' ) );
		if ( '' !== $reason ) {
			wc_add_notice( $reason, 'error' );
		}
	}

	/**
	 * Block checkout / Store API validation.
	 *
	 * @param WC_Order        $order   Order being created.
	 * @param WP_REST_Request $request Store API request.
	 */
	public static function block_checkout( $order, $request ): void {
		unset( $request );
		if ( ! is_object( $order ) || ! method_exists( $order, 'get_billing_phone' ) ) {
			return;
		}
		$reason = self::refusal_reason(
			(string) $order->get_billing_phone(),
			(string) $order->get_payment_method(),
			(float) $order->get_total()
		);
		if ( '' !== $reason && class_exists( '\Automattic\WooCommerce\StoreApi\Exceptions\RouteException' ) ) {
			throw new \Automattic\WooCommerce\StoreApi\Exceptions\RouteException(
				'ecomate_companion_blocked',
				esc_html( $reason ),
				400
			);
		}
	}
}
