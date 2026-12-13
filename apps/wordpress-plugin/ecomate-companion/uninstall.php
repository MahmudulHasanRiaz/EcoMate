<?php
/**
 * Uninstall: remove all plugin data (settings incl. bridge secret).
 *
 * @package EcoMateCompanion
 */

defined( 'WP_UNINSTALL_PLUGIN' ) || exit;

delete_option( 'ecomate_companion_settings' );
delete_option( 'ecomate_companion_config_cache' );
delete_option( 'ecomate_companion_config_fetched_at' );
delete_transient( 'ecomate_companion_config' );
delete_transient( 'ecomate_companion_config_fail' );
delete_transient( 'ecomate_companion_config_fail' );
