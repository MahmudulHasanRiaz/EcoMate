<?php
/**
 * Checkout guard — features that must run inside WordPress at checkout:
 * BD phone validation + canonicalisation, COD ceiling, phone/IP block
 * check, and order restriction in the tenant-selected mode:
 *   - global:    EcoMate judges against the tenant's full order list
 *                (signed restriction-check; manual blocks included).
 *   - site_only: this plugin judges against this site's local Woo
 *                orders (Jannat Fashion pattern); manual blocks still
 *                come from EcoMate when reachable.
 *
 * Fail posture: default FAIL-OPEN when EcoMate is unreachable — an
 * EcoMate outage must never stop a merchant's sales; the merchant may
 * choose fail-closed in settings. Site-only local judgment needs no
 * API, so it keeps working during an outage either way.
 *
 * Both checkout stacks covered (they share no hooks): classic
 * `woocommerce_checkout_process`, block Store API
 * `woocommerce_store_api_checkout_update_order_from_request`.
 * Order reads via WooCommerce CRUD only — HPOS-safe.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Checkout_Guard {

	public static function init(): void {
		add_action( 'woocommerce_checkout_process', array( __CLASS__, 'classic_checkout' ) );
		add_action( 'woocommerce_store_api_checkout_update_order_from_request', array( __CLASS__, 'block_checkout' ), 10, 2 );
		// Store canonical +880… on the order (classic stack).
		add_filter( 'woocommerce_checkout_posted_data', array( __CLASS__, 'canonicalize_posted_phone' ) );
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

	public static function phone_validation_enabled(): bool {
		return EcoMate_Companion_Config::feature_enabled( 'phoneValidation', 'phone_validation_enabled' );
	}

	/** @param array<string,mixed> $data */
	public static function canonicalize_posted_phone( array $data ): array {
		if ( self::phone_validation_enabled() && ! empty( $data['billing_phone'] ) ) {
			$canonical = EcoMate_Companion_Phone::canonical( (string) $data['billing_phone'] );
			if ( '' !== $canonical ) {
				$data['billing_phone'] = $canonical;
			}
		}
		return $data;
	}

	private static function block_message( string $override = '', string $support_phone = '' ): string {
		$s   = EcoMate_Companion_Settings::get();
		$msg = '' !== $override ? $override : (string) $s['block_message'];
		if ( '' === $msg ) {
			$msg = __( 'Sorry, we cannot accept this order right now. Please contact us for help.', 'ecomate-companion' );
		}
		if ( '' !== $support_phone ) {
			$msg .= ' ' . sprintf(
				/* translators: %s: support phone number */
				__( 'Contact support: %s', 'ecomate-companion' ),
				$support_phone
			);
		}
		return $msg;
	}

	/** COD ceiling: synced config wins when connected, else local setting. */
	private static function cod_max_amount(): float {
		$wc = EcoMate_Companion_Config::companion();
		if ( isset( $wc['codCeiling'] ) && is_array( $wc['codCeiling'] ) ) {
			return ! empty( $wc['codCeiling']['enabled'] )
				? max( 0.0, (float) ( $wc['codCeiling']['maxAmount'] ?? 0 ) )
				: 0.0;
		}
		$s = EcoMate_Companion_Settings::get();
		return (float) $s['cod_max_amount'];
	}

	/**
	 * Site-only judgment: count this site's recent orders for the phone
	 * (all stored phone forms). True when the limit is reached.
	 */
	public static function local_restriction_hit( string $phone, int $max_orders, int $window_minutes ): bool {
		if ( $max_orders < 1 || ! function_exists( 'wc_get_orders' ) ) {
			return false;
		}
		$variants = EcoMate_Companion_Phone::variants( $phone );
		if ( array() === $variants ) {
			return false;
		}
		$since = time() - ( $window_minutes * MINUTE_IN_SECONDS );
		$count = 0;
		foreach ( $variants as $variant ) {
			$orders = wc_get_orders(
				array(
					'billing_phone' => $variant,
					'date_created'  => '>=' . $since,
					'status'        => array( 'pending', 'processing', 'on-hold', 'completed' ),
					'limit'         => $max_orders,
					'return'        => 'ids',
				)
			);
			$count += is_array( $orders ) ? count( $orders ) : 0;
			if ( $count >= $max_orders ) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Shared decision. Returns an error message to refuse the order, or
	 * '' to allow it. Also used by the phone-blur pre-check AJAX.
	 */
	public static function refusal_reason( string $phone, string $payment_method = '', float $total = 0.0 ): string {
		$s = EcoMate_Companion_Settings::get();

		// BD phone validation (empty phone: WooCommerce required-field
		// handling applies, matching WooMate behaviour).
		if ( self::phone_validation_enabled() && '' !== trim( $phone )
			&& ! EcoMate_Companion_Phone::is_valid( $phone ) ) {
			return __( 'Please enter a valid Bangladeshi mobile number (01XXXXXXXXX).', 'ecomate-companion' );
		}
		$canonical = EcoMate_Companion_Phone::canonical( $phone );
		$phone     = '' !== $canonical ? $canonical : $phone;

		// COD ceiling (fake-order exposure cap).
		$cod_max = self::cod_max_amount();
		if ( $cod_max > 0 && 'cod' === $payment_method && $total > $cod_max ) {
			return __( 'Cash on delivery is not available for orders of this amount. Please choose another payment method or contact us.', 'ecomate-companion' );
		}

		$connected   = EcoMate_Companion_Settings::is_connected_configured();
		$restriction = EcoMate_Companion_Config::order_restriction();
		$fail_closed = 'closed' === $s['fail_mode'];

		if ( $connected && ! empty( $restriction['enabled'] ) ) {
			$mode     = ( $restriction['mode'] ?? 'global' ) === 'site_only' ? 'site_only' : 'global';
			$max      = max( 1, (int) ( $restriction['maxOrders'] ?? 1 ) );
			$window   = max( 1, (int) ( $restriction['timeWindowMinutes'] ?? 1440 ) );
			$message  = (string) ( $restriction['message'] ?? '' );
			$support  = (string) ( $restriction['supportPhone'] ?? '' );
			$verdict  = EcoMate_Companion_Api_Client::restriction_check( $phone, self::client_ip() );

			if ( null !== $verdict && empty( $verdict['allowed'] ) ) {
				return self::block_message(
					(string) ( $verdict['message'] ?? $message ),
					(string) ( $verdict['supportPhone'] ?? $support )
				);
			}
			if ( 'site_only' === $mode ) {
				// Local judgment runs regardless of API reachability.
				if ( self::local_restriction_hit( $phone, $max, $window ) ) {
					return self::block_message( $message, $support );
				}
				return '';
			}
			// Global mode, EcoMate unreachable: merchant fail posture.
			// Deliberately NO local fallback — the tenant chose global
			// judgment; a local subset would double-restrict.
			if ( null === $verdict && $fail_closed ) {
				return self::block_message( $message, $support );
			}
			return '';
		}

		// Legacy/local repeat guard (unconnected, or restriction not
		// enabled in EcoMate): Phase 1 behaviour preserved.
		if ( (int) $s['repeat_max_orders'] > 0 && '' !== $phone
			&& self::local_restriction_hit( $phone, (int) $s['repeat_max_orders'], (int) $s['repeat_window_minutes'] ) ) {
			return __( 'Too many recent orders from this phone number. Please wait a while or contact us.', 'ecomate-companion' );
		}

		// Phone/IP block check (when restriction verdict not already used).
		if ( ! empty( $s['block_check_enabled'] ) && $connected ) {
			$result = EcoMate_Companion_Api_Client::contact_check( $phone, self::client_ip() );
			if ( null === $result ) {
				return $fail_closed ? self::block_message() : '';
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
		// Canonicalise stored phone on the block stack too.
		if ( self::phone_validation_enabled() ) {
			$canonical = EcoMate_Companion_Phone::canonical( (string) $order->get_billing_phone() );
			if ( '' !== $canonical && method_exists( $order, 'set_billing_phone' ) ) {
				$order->set_billing_phone( $canonical );
			}
		}
		$reason = self::refusal_reason(
			(string) $order->get_billing_phone(),
			(string) $order->get_payment_method(),
			(float) $order->get_total()
		);
		if ( '' !== $reason ) {
			if ( class_exists( '\\Automattic\\WooCommerce\\StoreApi\\Exceptions\\RouteException' ) ) {
				throw new \Automattic\WooCommerce\StoreApi\Exceptions\RouteException(
					'ecomate_companion_blocked',
					esc_html( $reason ),
					400
				);
			}
			// No RouteException (unexpected Woo version): still refuse —
			// a guard decision must never silently allow the order.
			throw new Exception( esc_html( $reason ) ); // phpcs:ignore WordPress.Security.EscapeOutput.ExceptionNotEscaped -- message escaped above.
		}
	}
}
