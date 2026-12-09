<?php
/**
 * Plugin Name:       EcoMate Companion
 * Plugin URI:        https://ecomate.bd
 * Description:       Connects a WordPress/WooCommerce site to EcoMate: entitled browser + server tracking, checkout phone validation, Global/Site-only order restriction, incomplete-checkout capture, COD ceiling.
 * Version:           0.2.0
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

define( 'ECOMATE_COMPANION_VERSION', '0.2.0' );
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

add_action(
	'plugins_loaded',
	static function () {
		load_plugin_textdomain( 'ecomate-companion', false, dirname( plugin_basename( ECOMATE_COMPANION_FILE ) ) . '/languages' );
		EcoMate_Companion_Settings::init();
		EcoMate_Companion_Tracking::init();
		EcoMate_Companion_Checkout_Guard::init();
		EcoMate_Companion_Checkout_Features::init();
	}
);

/**
 * Admin notice while the bridge connection is not configured.
 * The plugin is inert in that state: no checkout checks, no API calls.
 * (Tracking pixels entered locally still work — they need no connection.)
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
