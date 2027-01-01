#pragma once
#include <stdint.h>

/* Pure retry/gating policies for the main loop. Time is microseconds from
 * the caller's wrapping 32-bit clock; comparisons use signed differences. */

/* Entering serial download on a nearly empty battery risks dying mid-flash.
 * Refuse only on a known low charge with no VBUS: an unknown SOC (0xFFFF,
 * or anything above 100) and any VBUS source both allow it. */
#define SDP_LOW_BATTERY_PERCENT 10u
static int sdp_low_battery_refuse(uint16_t soc, int vbus_present) {
    return !vbus_present && soc < SDP_LOW_BATTERY_PERCENT;
}

/* Periodic NVM save: exponential skip between attempts, but a bounded total
 * per distinct state. A changed signature (or a success) re-arms the budget;
 * an unchanged failing state stops retrying until it changes or reboots. */
#define NVM_SAVE_MAX_ATTEMPTS 8u
typedef struct {
    uint8_t attempts;
    uint8_t skip;
    uint8_t sig_valid;
    uint32_t sig;
} nvm_save_retry_t;

static void nvm_save_retry_reset(nvm_save_retry_t *s) {
    s->attempts = 0u;
    s->skip = 0u;
    s->sig_valid = 0u;
    s->sig = 0u;
}

/* One periodic tick. Returns 1 when the caller should attempt a save now. */
static int nvm_save_retry_step(nvm_save_retry_t *s, uint32_t sig, int pending) {
    if (!pending) {
        nvm_save_retry_reset(s);
        return 0;
    }
    if (s->sig_valid && s->sig != sig)
        nvm_save_retry_reset(s);
    if (s->skip) {
        s->skip--;
        return 0;
    }
    return s->attempts < NVM_SAVE_MAX_ATTEMPTS;
}

static void nvm_save_retry_result(nvm_save_retry_t *s, uint32_t sig, int success) {
    if (success) {
        nvm_save_retry_reset(s);
        return;
    }
    if (s->attempts < NVM_SAVE_MAX_ATTEMPTS)
        s->attempts++;
    s->sig = sig;
    s->sig_valid = 1u;
    /* Skip 1, 3, 7, then 15 periodic ticks between attempts. */
    s->skip = (uint8_t)((1u << (s->attempts < 4u ? s->attempts : 4u)) - 1u);
}

/* Watchdog fault accounting in the SNVS word: magic, fault count in the low
 * byte, and bit 8 marking a reset the firmware requested on purpose. The
 * marker is consumed by the next boot accounting either way. */
#define WDOG_FAULT_MAGIC 0x464C5400u
#define WDOG_INTENTIONAL_BIT (1u << 8)
#define WDOG_SRSR_POWER_ON ((1u << 0) | (1u << 3))
#define WDOG_SRSR_SYSRESETREQ (1u << 1)
#define WDOG_SRSR_RTWDOG (1u << 7)

static uint32_t wdog_intentional_word(uint8_t faults) {
    return WDOG_FAULT_MAGIC | WDOG_INTENTIONAL_BIT | faults;
}

/* Returns the word to store back (marker cleared) and the fault count. A
 * watchdog reset always counts; a marked SYSRESETREQ does not; an unmarked
 * one (lockup/fault path) does. Power-on clears the count. */
static uint32_t wdog_boot_account_word(uint32_t srsr, uint32_t saved, uint8_t *faults_out) {
    int known = (saved & 0xFFFFFE00u) == WDOG_FAULT_MAGIC;
    uint32_t faults = known ? (saved & 0xFFu) : 0u;
    int intentional = known && (saved & WDOG_INTENTIONAL_BIT) != 0u;
    if (srsr & WDOG_SRSR_RTWDOG)
        faults++;
    else if (srsr & WDOG_SRSR_SYSRESETREQ) {
        if (!intentional)
            faults++;
    } else if (srsr & WDOG_SRSR_POWER_ON)
        faults = 0u;
    if (faults > 255u)
        faults = 255u;
    *faults_out = (uint8_t)faults;
    return WDOG_FAULT_MAGIC | faults;
}

/* Classic re-page after a failed/timed-out page: bounded attempts inside a
 * bounded window from the first failure, so a host that stays away is not
 * paged forever. Cancellation (success, profile/slot change, wired input,
 * radio mute, user block, auth failure) is the caller's decision and clears
 * the whole budget. */
#define CLASSIC_REPAGE_MAX_ATTEMPTS 5u
#define CLASSIC_REPAGE_WINDOW_US 180000000u
typedef struct {
    uint8_t attempts; /* re-pages scheduled so far */
    uint8_t pending;
    uint32_t first_failure_us;
    uint32_t due_us;
} classic_repage_t;

static uint32_t classic_repage_delay_us(uint8_t attempt) {
    static const uint32_t delays[CLASSIC_REPAGE_MAX_ATTEMPTS] = {
        2000000u, 5000000u, 10000000u, 30000000u, 60000000u};
    return attempt < CLASSIC_REPAGE_MAX_ATTEMPTS ? delays[attempt] : 0u;
}

static void classic_repage_cancel(classic_repage_t *s) {
    s->attempts = 0u;
    s->pending = 0u;
    s->first_failure_us = 0u;
    s->due_us = 0u;
}

/* A page the caller started by other means supersedes the pending re-page;
 * the attempt budget carries over to that page's outcome. */
static void classic_repage_superseded(classic_repage_t *s) {
    s->pending = 0u;
}

/* Record a paging failure/timeout. Returns 1 when a re-page was scheduled. */
static int classic_repage_failed(classic_repage_t *s, uint32_t now) {
    if (s->attempts >= CLASSIC_REPAGE_MAX_ATTEMPTS) {
        s->pending = 0u;
        return 0;
    }
    if (s->attempts == 0u)
        s->first_failure_us = now;
    uint32_t due = now + classic_repage_delay_us(s->attempts);
    if ((uint32_t)(due - s->first_failure_us) > CLASSIC_REPAGE_WINDOW_US) {
        s->pending = 0u;
        return 0;
    }
    s->due_us = due;
    s->pending = 1u;
    s->attempts++;
    return 1;
}

static int classic_repage_take(classic_repage_t *s, uint32_t now) {
    if (!s->pending || (int32_t)(now - s->due_us) < 0)
        return 0;
    s->pending = 0u;
    return 1;
}

/* Bluetooth boot retry: a failed radio bootstrap is retried a bounded number
 * of times instead of leaving the pad radio-less until reboot. Eligibility
 * (no radio yet, no USB configuration, not wired) is the caller's gate; an
 * ineligible moment defers the retry without consuming it. */
#define BT_BOOT_MAX_RETRIES 3u
typedef struct {
    uint8_t retries; /* retries already taken */
    uint8_t pending;
    uint32_t due_us;
} bt_boot_retry_t;

static uint32_t bt_boot_retry_delay_us(uint8_t retry) {
    static const uint32_t delays[BT_BOOT_MAX_RETRIES] = {2000000u, 5000000u, 15000000u};
    return retry < BT_BOOT_MAX_RETRIES ? delays[retry] : 0u;
}

static void bt_boot_retry_cancel(bt_boot_retry_t *s) {
    s->retries = 0u;
    s->pending = 0u;
    s->due_us = 0u;
}

/* Record a failed boot. fresh=1 for a caller-initiated boot (initial,
 * profile/slot switch, wake), which re-arms the whole budget. Returns 1
 * when a retry was scheduled. */
static int bt_boot_retry_failed(bt_boot_retry_t *s, uint32_t now, int fresh) {
    if (fresh)
        s->retries = 0u;
    if (s->retries >= BT_BOOT_MAX_RETRIES) {
        s->pending = 0u;
        return 0;
    }
    s->due_us = now + bt_boot_retry_delay_us(s->retries);
    s->pending = 1u;
    return 1;
}

static int bt_boot_retry_take(bt_boot_retry_t *s, uint32_t now, int eligible) {
    if (!s->pending || !eligible || (int32_t)(now - s->due_us) < 0)
        return 0;
    s->pending = 0u;
    s->retries++;
    return 1;
}
