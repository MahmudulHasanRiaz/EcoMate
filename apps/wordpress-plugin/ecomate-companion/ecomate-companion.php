<?php
/**
 * Plugin Name:       EcoMate Companion
 * Plugin URI:        https://ecomate.bd
 * Description:       Connects a WordPress/WooCommerce site to EcoMate: direct pre-purchase browser + server tracking (Purchase sent by EcoMate only), checkout phone validation/block, Global/Site-only order restriction, incomplete-checkout capture, COD ceiling.
 * Version:           0.3.1
 * Author:            EcoMate
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       ecomate-companion
 * Requires at least: 6.5
 * Requires PHP:      8.0
 * WC requires at least: 8.2
 * WC tested up to:   9.0
 *
 * WooCommerce is optional: tracking works on plain WordPress; checkout
 * guard and order restrictions activate only when WooCommerce is present.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

define( 'ECOMATE_COMPANION_VERSION', '0.3.1' );
define( 'ECOMATE_COMPANION_FILE', __FILE__ );
define( 'ECOMATE_COMPANION_DIR', plugin_dir_path( __FILE__ ) );
define( 'ECOMATE_COMPANION_URL', plugin_dir_url( __FILE__ ) );

/*
 * HPOS (custom_order_tables) + Cart/Checkout Blocks compatibility.
 * Safe to declare: every order read in this plugin goes through WooCommerce
 * CRUD (wc_get_orders / WC_Order getters), never post meta or WP_Query on
 * shop_order, and checkout validation hooks both the classic shortcode
 * checkout and the Store API (block) checkout.
 */
add_action(
	'before_woocommerce_init',
	static function () {
		if ( class_exists( \Automattic\WooCommerce\Utilities\FeaturesUtil::class ) ) {
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'custom_order_tables', ECOMATE_COMPANION_FILE, true );
			\Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility( 'cart_checkout_blocks', ECOMATE_COMPANION_FILE, true );
		}
	}
);

require_once ECOMATE_COMPANION_DIR . 'includes/class-settings.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-phone.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-api-client.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-config.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-tracking.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-checkout-guard.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-checkout-features.php';
require_once ECOMATE_COMPANION_DIR . 'includes/class-order-link.php';

add_action(
	'plugins_loaded',
	static function () {
		load_plugin_textdomain( 'ecomate-companion', false, dirname( plugin_basename( ECOMATE_COMPANION_FILE ) ) . '/languages' );
		EcoMate_Companion_Settings::init();
		EcoMate_Companion_Tracking::init();
		EcoMate_Companion_Checkout_Guard::init();
		EcoMate_Companion_Checkout_Features::init();
	EcoMate_Companion_Order_Link::init();
	}
);

/**
 * Admin notice while the bridge connection is not configured.
 * The plugin is inert in that state: no tracking (auth gate — pixels
 * come only from authenticated EcoMate config), no API calls.
 */
add_action(
	'admin_notices',
	static function () {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}
		if ( EcoMate_Companion_Settings::is_connected_configured() ) {
			return;
		}
		$url = admin_url( 'options-general.php?page=ecomate-companion' );
		printf(
			'<div class="notice notice-warning"><p>%s <a href="%s">%s</a></p></div>',
			esc_html__( 'EcoMate Companion is not connected yet, so checkout block checks are inactive.', 'ecomate-companion' ),
			esc_url( $url ),
			esc_html__( 'Open EcoMate Companion settings', 'ecomate-companion' )
		);
	}
);

/**
 * Duplicate-pixel warning: another tracking plugin active alongside
 * this one double-counts pre-purchase events and may fire Purchase
 * outside EcoMate's control (external-site model onboarding rule).
 */
add_action(
	'admin_notices',
	static function () {
		if ( ! current_user_can( 'manage_options' )
			|| ! EcoMate_Companion_Settings::is_connected_configured() ) {
			return;
		}
		$dupes = EcoMate_Companion_Tracking::duplicate_pixel_plugins();
		if ( array() === $dupes ) {
			return;
		}
		printf(
			'<div class="notice notice-warning"><p>%s</p></div>',
			esc_html(
				sprintf(
					/* translators: %s: comma-separated plugin names */
					__( 'EcoMate Companion: another tracking plugin is active (%s). Duplicate pixels double-count events and may fire Purchase outside EcoMate. Deactivate the other pixel source so EcoMate tracking is the only one.', 'ecomate-companion' ),
					implode( ', ', $dupes )
				)
			)
		);
	}
);
