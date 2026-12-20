<?php
/**
 * Settings: one array option, Settings API (nonce + capability supplied by
 * settings_fields()/options.php), strict sanitize_callback on every field.
 *
 * The bridge secret is the store's EcoMate webhook secret. It is the ONLY
 * secret this plugin holds, it is never rendered back into the page, never
 * sent to the browser, and leaving the field blank keeps the stored value.
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Settings {

	public const OPTION = 'ecomate_companion_settings';
	public const GROUP  = 'ecomate_companion';
	public const PAGE   = 'ecomate-companion';

	/** @return array<string,mixed> */
	public static function defaults(): array {
		return array(
			'api_url'               => '',
			'store_id'              => '',
			'bridge_secret'         => '',
			'block_check_enabled'   => 0,
			'fail_mode'             => 'open', // open|closed when EcoMate is unreachable.
			'block_message'         => '',
			'cod_max_amount'        => 0, // 0 = no COD limit. Store currency.
			'repeat_max_orders'     => 0, // 0 = off. Orders per phone in window.
			'repeat_window_minutes' => 60,
			'phone_validation_enabled' => 1, // Local default; EcoMate config wins when connected.
			'incomplete_enabled'    => 1,
			'server_tracking_enabled' => 1,
			'last_test_status'      => '', // ''|ok|failed — set only by a real test call.
			'last_test_at'          => 0,
		);
	}

	/** @return array<string,mixed> */
	public static function get(): array {
		$saved = get_option( self::OPTION, array() );
		return array_merge( self::defaults(), is_array( $saved ) ? $saved : array() );
	}

	public static function is_connected_configured(): bool {
		$s = self::get();
		return '' !== $s['api_url'] && '' !== $s['store_id'] && '' !== $s['bridge_secret'];
	}

	public static function init(): void {
		add_action( 'admin_init', array( __CLASS__, 'register' ) );
		add_action( 'admin_menu', array( __CLASS__, 'menu' ) );
		add_action( 'admin_post_ecomate_companion_test', array( __CLASS__, 'handle_test_connection' ) );
	}

	public static function register(): void {
		register_setting(
			self::GROUP,
			self::OPTION,
			array(
				'type'              => 'array',
				'sanitize_callback' => array( __CLASS__, 'sanitize' ),
				'default'           => self::defaults(),
				'show_in_rest'      => false,
			)
		);
		add_settings_section( 'connection', __( 'EcoMate connection', 'ecomate-companion' ), '__return_false', self::PAGE );
		add_settings_section( 'guard', __( 'Checkout guard & order restrictions', 'ecomate-companion' ), '__return_false', self::PAGE );
		add_settings_section( 'tracking', __( 'Tracking (from EcoMate)', 'ecomate-companion' ), array( __CLASS__, 'render_tracking_section' ), self::PAGE );

		$fields = array(
			'connection' => array(
				'api_url'       => array( __( 'EcoMate API URL', 'ecomate-companion' ), 'url', __( 'Tenant API base, e.g. https://your-tenant.example.com — no trailing path.', 'ecomate-companion' ) ),
				'store_id'      => array( __( 'Store ID', 'ecomate-companion' ), 'text', __( 'The connected store UUID from EcoMate → Sales Channels.', 'ecomate-companion' ) ),
				'bridge_secret' => array( __( 'Bridge secret (site key)', 'ecomate-companion' ), 'password', __( 'The store webhook secret from EcoMate. Stored only here; leave blank to keep the current value.', 'ecomate-companion' ) ),
			),
			'guard'      => array(
				'block_check_enabled'   => array( __( 'Phone/IP block check at checkout', 'ecomate-companion' ), 'checkbox', '' ),
				'fail_mode'             => array( __( 'If EcoMate is unreachable', 'ecomate-companion' ), 'fail_mode', __( 'Fail-open lets the order through; fail-closed blocks checkout until EcoMate answers.', 'ecomate-companion' ) ),
				'block_message'         => array( __( 'Blocked-order message', 'ecomate-companion' ), 'text', __( 'Shown to a blocked customer. Blank uses the default.', 'ecomate-companion' ) ),
				'cod_max_amount'        => array( __( 'COD maximum amount (0 = off)', 'ecomate-companion' ), 'number', __( 'Cash-on-delivery orders above this total are refused.', 'ecomate-companion' ) ),
				'repeat_max_orders'     => array( __( 'Repeat-order limit per phone (0 = off)', 'ecomate-companion' ), 'number', '' ),
				'repeat_window_minutes' => array( __( 'Repeat-order window (minutes)', 'ecomate-companion' ), 'number', __( 'Local fallback only. When connected, order restriction (Global vs Site-only) is set in EcoMate → Blocking Settings → WordPress Companion.', 'ecomate-companion' ) ),
				'phone_validation_enabled' => array( __( 'BD phone validation at checkout', 'ecomate-companion' ), 'checkbox', '' ),
				'incomplete_enabled'    => array( __( 'Capture incomplete checkouts to EcoMate', 'ecomate-companion' ), 'checkbox', '' ),
				'server_tracking_enabled' => array( __( 'Server-side pre-purchase events direct to Meta / TikTok / GA4', 'ecomate-companion' ), 'checkbox', __( 'Sent direct from this site with your EcoMate-configured tokens, sharing the browser event_id. Purchase is sent by EcoMate only, never by this site.', 'ecomate-companion' ) ),
			),
		);
		foreach ( $fields as $section => $section_fields ) {
			foreach ( $section_fields as $key => $field ) {
				add_settings_field(
					$key,
					$field[0],
					array( __CLASS__, 'render_field' ),
					self::PAGE,
					$section,
					array(
						'key'  => $key,
						'type' => $field[1],
						'help' => $field[2],
					)
				);
			}
		}
	}

	/**
	 * Tracking section intro: config comes from EcoMate, never typed here.
	 * Shows synced platforms + server-token presence (booleans only —
	 * token values are never rendered) and duplicate-pixel warning.
	 */
	public static function render_tracking_section(): void {
		echo '<p>' . esc_html__( 'Pixel IDs and server tokens are configured once in EcoMate and pulled here after authentication. There are no manual pixel fields in WordPress. Pre-purchase events go direct from this site to Meta/TikTok/Google/GA4; Purchase is sent by EcoMate only.', 'ecomate-companion' ) . '</p>';
		if ( ! self::is_connected_configured() ) {
			echo '<p><strong>' . esc_html__( 'Not connected: tracking is off until this site authenticates against EcoMate.', 'ecomate-companion' ) . '</strong></p>';
			return;
		}
		if ( ! EcoMate_Companion_Config::is_authenticated() ) {
			echo '<p><strong>' . esc_html__( 'Connected settings saved, but EcoMate has not authenticated this site yet (config fetch failed). Tracking stays off. Run “Test connection”.', 'ecomate-companion' ) . '</strong></p>';
			return;
		}
		$p     = EcoMate_Companion_Config::platforms();
		$lines = array();
		foreach ( $p['meta'] as $d ) {
			$lines[] = sprintf( 'Meta %s (browser%s)', $d['pixelId'], '' !== $d['accessToken'] ? ' + server' : ', server token not in EcoMate config yet' );
		}
		if ( '' !== $p['tiktok']['pixelCode'] ) {
			$lines[] = sprintf( 'TikTok %s (browser%s)', $p['tiktok']['pixelCode'], '' !== $p['tiktok']['accessToken'] ? ' + server' : ', server token not in EcoMate config yet' );
		}
		if ( '' !== $p['ga4']['measurementId'] ) {
			$ga4_server = '' !== $p['ga4']['apiSecret'] && ! empty( $p['ga4']['serverEvents'] );
			$lines[] = sprintf(
				'GA4 %s (%s)',
				$p['ga4']['measurementId'],
				$ga4_server
					? 'server events direct from this site; browser GA4 events suppressed so nothing double-counts (GA4 has no dedup)'
					: 'browser only; server events off or secret not in EcoMate config yet'
			);
		}
		if ( '' !== $p['google_ads']['conversionId'] ) {
			$lines[] = sprintf(
				'Google Ads %s (%s)',
				$p['google_ads']['conversionId'],
				array() !== $p['google_ads']['labels']
					? 'browser pre-purchase conversions; no server upload (EcoMate config supplies no Google Ads server credentials)'
					: 'tag only — no pre-purchase conversion labels in EcoMate config yet, and no server upload (EcoMate config supplies no Google Ads server credentials)'
			);
		}
		if ( '' !== $p['clarity'] ) {
			$lines[] = sprintf( 'Microsoft Clarity %s (browser)', $p['clarity'] );
		}
		echo '<p>' . esc_html(
			array() === $lines
				? __( 'Synced from EcoMate: no tracking platforms entitled/enabled for this tenant.', 'ecomate-companion' )
				: sprintf(
					/* translators: %s: platform list */
					__( 'Synced from EcoMate: %s.', 'ecomate-companion' ),
					implode( '; ', $lines )
				)
		) . '</p>';
		$dupes = EcoMate_Companion_Tracking::duplicate_pixel_plugins();
		if ( array() !== $dupes ) {
			echo '<p><strong>' . esc_html(
				sprintf(
					/* translators: %s: comma-separated plugin names */
					__( 'Warning: another tracking plugin is active (%s). Duplicate pixels double-count events and may fire Purchase outside EcoMate. Deactivate the other pixel source.', 'ecomate-companion' ),
					implode( ', ', $dupes )
				)
			) . '</strong></p>';
		}
	}

	/** @param array{key:string,type:string,help:string} $args */
	public static function render_field( array $args ): void {
		$s     = self::get();
		$key   = $args['key'];
		$name  = self::OPTION . '[' . $key . ']';
		$value = $s[ $key ] ?? '';
		if ( 'checkbox' === $args['type'] ) {
			printf(
				'<label><input type="checkbox" name="%s" value="1" %s /> %s</label>',
				esc_attr( $name ),
				checked( 1, (int) $value, false ),
				esc_html__( 'Enabled', 'ecomate-companion' )
			);
		} elseif ( 'fail_mode' === $args['type'] ) {
			printf( '<select name="%s">', esc_attr( $name ) );
			foreach ( array(
				'open'   => __( 'Fail open (allow order)', 'ecomate-companion' ),
				'closed' => __( 'Fail closed (block checkout)', 'ecomate-companion' ),
			) as $mode => $label ) {
				printf( '<option value="%s" %s>%s</option>', esc_attr( $mode ), selected( $mode, $value, false ), esc_html( $label ) );
			}
			echo '</select>';
		} elseif ( 'password' === $args['type'] ) {
			// Never echo the stored secret back into the page.
			printf(
				'<input type="password" name="%s" value="" autocomplete="new-password" class="regular-text" placeholder="%s" />',
				esc_attr( $name ),
				'' !== $value ? esc_attr__( '•••••••• (saved — blank keeps it)', 'ecomate-companion' ) : ''
			);
		} else {
			printf(
				'<input type="%s" name="%s" value="%s" class="regular-text" %s />',
				esc_attr( $args['type'] ),
				esc_attr( $name ),
				esc_attr( (string) $value ),
				'number' === $args['type'] ? 'min="0" step="any"' : ''
			);
		}
		if ( '' !== $args['help'] ) {
			printf( '<p class="description">%s</p>', esc_html( $args['help'] ) );
		}
	}

	/**
	 * @param mixed $input Raw submitted option.
	 * @return array<string,mixed>
	 */
	public static function sanitize( $input ): array {
		$old   = self::get();
		$input = is_array( $input ) ? $input : array();
		$out   = self::defaults();

		$out['api_url'] = isset( $input['api_url'] ) ? esc_url_raw( trim( (string) wp_unslash( $input['api_url'] ) ) ) : '';
		// HTTPS only: the bridge secret signs requests; never over plain HTTP
		// (localhost excepted for development).
		if ( '' !== $out['api_url'] ) {
			$host = (string) wp_parse_url( $out['api_url'], PHP_URL_HOST );
			if ( 'https' !== wp_parse_url( $out['api_url'], PHP_URL_SCHEME ) && ! in_array( $host, array( 'localhost', '127.0.0.1' ), true ) ) {
				add_settings_error( self::OPTION, 'api_url_https', __( 'EcoMate API URL must use HTTPS.', 'ecomate-companion' ) );
				$out['api_url'] = $old['api_url'];
			}
			$out['api_url'] = rtrim( $out['api_url'], '/' );
		}

		$out['store_id'] = isset( $input['store_id'] ) ? sanitize_text_field( wp_unslash( $input['store_id'] ) ) : '';

		$secret = isset( $input['bridge_secret'] ) ? trim( (string) wp_unslash( $input['bridge_secret'] ) ) : '';
		$out['bridge_secret'] = '' !== $secret ? $secret : $old['bridge_secret'];

		$out['block_check_enabled']   = empty( $input['block_check_enabled'] ) ? 0 : 1;
		$out['phone_validation_enabled'] = empty( $input['phone_validation_enabled'] ) ? 0 : 1;
		$out['incomplete_enabled']    = empty( $input['incomplete_enabled'] ) ? 0 : 1;
		$out['server_tracking_enabled'] = empty( $input['server_tracking_enabled'] ) ? 0 : 1;
		$out['fail_mode']             = isset( $input['fail_mode'] ) && 'closed' === $input['fail_mode'] ? 'closed' : 'open';
		$out['block_message']         = isset( $input['block_message'] ) ? sanitize_text_field( wp_unslash( $input['block_message'] ) ) : '';
		$out['cod_max_amount']        = isset( $input['cod_max_amount'] ) ? max( 0.0, (float) $input['cod_max_amount'] ) : 0.0;
		$out['repeat_max_orders']     = isset( $input['repeat_max_orders'] ) ? absint( $input['repeat_max_orders'] ) : 0;
		$out['repeat_window_minutes'] = isset( $input['repeat_window_minutes'] ) ? max( 1, absint( $input['repeat_window_minutes'] ) ) : 60;

		// No manual pixel/token fields: tracking config comes only from
		// authenticated EcoMate config. Legacy local pixel ids are dropped.

		// Connection identity changed → previous verification no longer applies.
		$identity_changed = $out['api_url'] !== $old['api_url'] || $out['store_id'] !== $old['store_id'] || $out['bridge_secret'] !== $old['bridge_secret'];
		$out['last_test_status'] = $identity_changed ? '' : $old['last_test_status'];
		$out['last_test_at']     = $identity_changed ? 0 : (int) $old['last_test_at'];

		if ( $identity_changed && class_exists( 'EcoMate_Companion_Config' ) ) {
			EcoMate_Companion_Config::clear();
		}

		return $out;
	}

	public static function menu(): void {
		add_options_page(
			__( 'EcoMate Companion', 'ecomate-companion' ),
			__( 'EcoMate Companion', 'ecomate-companion' ),
			'manage_options',
			self::PAGE,
			array( __CLASS__, 'render_page' )
		);
	}

	public static function render_page(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}
		$s = self::get();
		echo '<div class="wrap"><h1>' . esc_html__( 'EcoMate Companion', 'ecomate-companion' ) . '</h1>';
		// Honest status: configured ≠ verified. Verified only after a real call.
		if ( ! self::is_connected_configured() ) {
			echo '<p><strong>' . esc_html__( 'Status: not configured — checkout block checks are inactive.', 'ecomate-companion' ) . '</strong></p>';
		} elseif ( 'ok' === $s['last_test_status'] ) {
			printf(
				'<p><strong>%s</strong></p>',
				esc_html( sprintf( /* translators: %s: date/time */ __( 'Status: connected (verified %s).', 'ecomate-companion' ), wp_date( 'Y-m-d H:i', (int) $s['last_test_at'] ) ) )
			);
		} elseif ( 'failed' === $s['last_test_status'] ) {
			echo '<p><strong>' . esc_html__( 'Status: configured, but the last connection test failed. Check the API URL, Store ID and bridge secret.', 'ecomate-companion' ) . '</strong></p>';
		} else {
			echo '<p><strong>' . esc_html__( 'Status: configured, not yet verified. Run “Test connection”.', 'ecomate-companion' ) . '</strong></p>';
		}
		if ( self::is_connected_configured() && class_exists( 'EcoMate_Companion_Config' ) ) {
			$restriction = EcoMate_Companion_Config::order_restriction();
			if ( array() !== $restriction ) {
				printf(
					'<p>%s</p>',
					esc_html(
						sprintf(
							/* translators: 1: on/off, 2: mode, 3: max orders, 4: window minutes */
							__( 'Synced from EcoMate: order restriction %1$s, mode %2$s (max %3$d orders per %4$d minutes). Change it in EcoMate → Blocking Settings.', 'ecomate-companion' ),
							! empty( $restriction['enabled'] ) ? __( 'on', 'ecomate-companion' ) : __( 'off', 'ecomate-companion' ),
							( $restriction['mode'] ?? 'global' ) === 'site_only' ? __( 'Site-only (this site orders)', 'ecomate-companion' ) : __( 'Global (all EcoMate orders)', 'ecomate-companion' ),
							(int) ( $restriction['maxOrders'] ?? 1 ),
							(int) ( $restriction['timeWindowMinutes'] ?? 1440 )
						)
					)
				);
			}
		}
		echo '<form method="post" action="options.php">';
		settings_fields( self::GROUP );
		do_settings_sections( self::PAGE );
		submit_button();
		echo '</form>';
		echo '<form method="post" action="' . esc_url( admin_url( 'admin-post.php' ) ) . '">';
		wp_nonce_field( 'ecomate_companion_test' );
		echo '<input type="hidden" name="action" value="ecomate_companion_test" />';
		submit_button( __( 'Test connection', 'ecomate-companion' ), 'secondary' );
		echo '</form></div>';
	}

	public static function handle_test_connection(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( esc_html__( 'Unauthorized.', 'ecomate-companion' ) );
		}
		check_admin_referer( 'ecomate_companion_test' );
		$result = EcoMate_Companion_Api_Client::test_connection();
		if ( $result && class_exists( 'EcoMate_Companion_Config' ) ) {
			EcoMate_Companion_Config::refresh();
		}
		$s      = self::get();
		$s['last_test_status'] = $result ? 'ok' : 'failed';
		$s['last_test_at']     = time();
		// Bypass the form sanitize_callback for this internal write: it would
		// restore the previous test status (by design, so the settings form
		// cannot forge a verified state).
		remove_filter( 'sanitize_option_' . self::OPTION, array( __CLASS__, 'sanitize' ) );
		update_option( self::OPTION, $s );
		wp_safe_redirect( admin_url( 'options-general.php?page=' . self::PAGE ) );
		exit;
	}
}
