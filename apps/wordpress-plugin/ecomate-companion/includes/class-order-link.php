<?php
/**
 * Order link — EcoMate order number on the Woo order (Boss,
 * 2026-12-15 dual-number tracking): standalone stores track with the
 * WooCommerce order number; EcoMate-connected stores also have an
 * EcoMate order number, and guest tracking must accept EITHER with
 * the matching billing mobile.
 *
 * Contract: the EcoMate order number lives on the Woo order in meta
 * `_ecomate_order_number` (canonical — writers use this key only).
 * The Eco Fashion theme reads it (aliases `_ecomate_order_id`,
 * `ecomate_order_number` are read-only fallbacks there).
 *
 * Transport note: today nothing in the bridge returns an EcoMate
 * order number to this plugin (store-bridge routes are contact-check,
 * config, restriction-check, tracking/events, incomplete-orders), so
 * the number arrives either by EcoMate backend write-back through the
 * WooCommerce REST orders endpoint (`meta_data` with this key) or by
 * firing `ecomate_companion_order_linked` from an integration that
 * learns the link. This class is the single writer + admin display
 * for both paths; it never invents a number.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Order_Link {

	public const META_KEY = '_ecomate_order_number';

	public static function init(): void {
		/**
		 * Fired when an EcoMate order is linked/created for a Woo
		 * order. Args: Woo order ID (int), EcoMate order number
		 * (string, e.g. 261212-0001).
		 */
		add_action( 'ecomate_companion_order_linked', array( __CLASS__, 'handle_linked' ), 10, 2 );
		// Admin order screen (classic + HPOS both fire this hook).
		add_action( 'woocommerce_admin_order_data_after_billing_address', array( __CLASS__, 'admin_display' ) );
	}

	/** @param mixed $order_or_id Woo order ID or WC_Order. */
	public static function handle_linked( $order_or_id, $ecomate_order_number ): void {
		self::save( $order_or_id, (string) $ecomate_order_number );
	}

	/**
	 * Save the EcoMate order number onto the Woo order. Empty values
	 * never overwrite an existing link; re-saving the same value is
	 * a no-op. Returns true when the meta now holds the number.
	 *
	 * @param mixed $order_or_id Woo order ID or WC_Order.
	 */
	public static function save( $order_or_id, string $ecomate_order_number ): bool {
		$number = sanitize_text_field( trim( $ecomate_order_number ) );
		if ( '' === $number || ! function_exists( 'wc_get_order' ) ) {
			return false;
		}
		$order = is_object( $order_or_id ) ? $order_or_id : wc_get_order( absint( $order_or_id ) );
		if ( ! $order || ! method_exists( $order, 'update_meta_data' ) ) {
			return false;
		}
		if ( (string) $order->get_meta( self::META_KEY ) === $number ) {
			return true;
		}
		$order->update_meta_data( self::META_KEY, $number );
		$order->save();
		return true;
	}

	/** EcoMate order number on a Woo order, or '' when not linked. */
	public static function get( $order ): string {
		if ( ! is_object( $order ) || ! method_exists( $order, 'get_meta' ) ) {
			return '';
		}
		foreach ( array( self::META_KEY, '_ecomate_order_id', 'ecomate_order_number' ) as $key ) {
			$value = trim( (string) $order->get_meta( $key ) );
			if ( '' !== $value ) {
				return $value;
			}
		}
		return '';
	}

	/** Show the linked EcoMate number on the admin order screen. */
	public static function admin_display( $order ): void {
		$number = self::get( $order );
		if ( '' === $number ) {
			return;
		}
		printf(
			'<p><strong>%s</strong> %s</p>',
			esc_html__( 'EcoMate order:', 'ecomate-companion' ),
			esc_html( $number )
		);
	}
}
