<?php
/**
 * Bangladeshi mobile rules — one rule set for checkout validation,
 * restriction checks and incomplete capture (WooMate/Jannat pattern,
 * aligned with EcoMate backend normalizePhone: canonical +8801XXXXXXXXX,
 * operator prefix 013–019, nothing silently trimmed into validity).
 *
 * @package EcoMateCompanion
 */

defined( 'ABSPATH' ) || exit;

final class EcoMate_Companion_Phone {

	/** Canonical +8801XXXXXXXXX, or '' when not a valid BD mobile. */
	public static function canonical( string $phone ): string {
		$clean = preg_replace( '/[\s\-()]/', '', trim( $phone ) );
		if ( null === $clean || '' === $clean ) {
			return '';
		}
		if ( 1 === preg_match( '/^\+880(1[3-9]\d{8})$/', $clean, $m ) ) {
			return '+880' . $m[1];
		}
		if ( 1 === preg_match( '/^880(1[3-9]\d{8})$/', $clean, $m ) ) {
			return '+880' . $m[1];
		}
		if ( 1 === preg_match( '/^0(1[3-9]\d{8})$/', $clean, $m ) ) {
			return '+880' . $m[1];
		}
		return '';
	}

	public static function is_valid( string $phone ): bool {
		return '' !== self::canonical( $phone );
	}

	/** Local 01XXXXXXXXX form, or '' when invalid. */
	public static function local( string $phone ): string {
		$c = self::canonical( $phone );
		return '' === $c ? '' : '0' . substr( $c, 4 );
	}

	/**
	 * Every stored form of the number (+880…/880…/01…) for exact-match
	 * order lookups — legacy Woo orders may hold any of them.
	 *
	 * @return string[]
	 */
	public static function variants( string $phone ): array {
		$c = self::canonical( $phone );
		if ( '' === $c ) {
			return array();
		}
		return array( $c, substr( $c, 1 ), '0' . substr( $c, 4 ) );
	}
}
