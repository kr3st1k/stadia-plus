/* Host tests for the pure reliability policies: SDP battery gate, bounded
 * NVM save retries, watchdog intentional-reset accounting, Classic re-page
 * backoff, Bluetooth boot retry schedule, and LED I2C retry backoff. */
#include <assert.h>
#include <stdint.h>
#include "controller_profile.h"
#include "led_control.h"
#include "reliability_policy.h"

static void sdp_gate(void) {
    assert(HID_CFG_STATUS_LOCKED == 8u);
    assert(HID_CFG_STATUS_LOW_BATTERY == 9u);
    assert(sdp_low_battery_refuse(0u, 0));
    assert(sdp_low_battery_refuse(9u, 0));
    assert(!sdp_low_battery_refuse(10u, 0));
    assert(!sdp_low_battery_refuse(100u, 0));
    assert(!sdp_low_battery_refuse(0xFFFFu, 0)); /* unknown SOC allows */
    assert(!sdp_low_battery_refuse(101u, 0));
    assert(!sdp_low_battery_refuse(0u, 1)); /* VBUS allows */
    assert(!sdp_low_battery_refuse(9u, 1));
}

static void nvm_retry(void) {
    nvm_save_retry_t s = {0};
    const uint32_t sig_a = 0x11111111u, sig_b = 0x22222222u;
    /* Attempt, then skip 1, 3, 7, 15, 15... ticks between attempts. */
    static const uint8_t gaps[] = {1u, 3u, 7u, 15u, 15u, 15u, 15u};
    unsigned attempts = 0;
    for (unsigned gap = 0; gap < sizeof(gaps); ++gap) {
        assert(nvm_save_retry_step(&s, sig_a, 1));
        attempts++;
        nvm_save_retry_result(&s, sig_a, 0);
        for (unsigned i = 0; i < gaps[gap]; ++i)
            assert(!nvm_save_retry_step(&s, sig_a, 1));
    }
    assert(nvm_save_retry_step(&s, sig_a, 1));
    attempts++;
    nvm_save_retry_result(&s, sig_a, 0);
    assert(attempts == NVM_SAVE_MAX_ATTEMPTS);
    /* Exhausted for this state: no more attempts, however long it stays. */
    for (unsigned i = 0; i < 1000u; ++i)
        assert(!nvm_save_retry_step(&s, sig_a, 1));
    /* A changed state re-arms the budget immediately. */
    assert(nvm_save_retry_step(&s, sig_b, 1));
    nvm_save_retry_result(&s, sig_b, 0);
    assert(!nvm_save_retry_step(&s, sig_b, 1)); /* first skip tick */
    assert(nvm_save_retry_step(&s, sig_b, 1));
    /* Success resets; nothing pending also resets. */
    nvm_save_retry_result(&s, sig_b, 1);
    assert(s.attempts == 0u && !s.sig_valid);
    assert(nvm_save_retry_step(&s, sig_b, 1));
    nvm_save_retry_result(&s, sig_b, 0);
    assert(!nvm_save_retry_step(&s, sig_b, 0));
    assert(s.attempts == 0u);
    assert(nvm_save_retry_step(&s, sig_b, 1));
}

static void watchdog_accounting(void) {
    uint8_t faults = 0xEEu;
    uint32_t word = wdog_intentional_word(2u);
    assert(word == (0x464C5400u | (1u << 8) | 2u));
    /* Intentional SYSRESETREQ: no count, marker consumed, count kept. */
    uint32_t stored = wdog_boot_account_word(WDOG_SRSR_SYSRESETREQ, word, &faults);
    assert(faults == 2u);
    assert(stored == (WDOG_FAULT_MAGIC | 2u));
    /* Plain SYSRESETREQ (fault path) counts. */
    stored = wdog_boot_account_word(WDOG_SRSR_SYSRESETREQ, WDOG_FAULT_MAGIC | 2u, &faults);
    assert(faults == 3u && stored == (WDOG_FAULT_MAGIC | 3u));
    /* RTWDOG counts even if a marker was left behind. */
    stored = wdog_boot_account_word(WDOG_SRSR_RTWDOG, word, &faults);
    assert(faults == 3u && stored == (WDOG_FAULT_MAGIC | 3u));
    /* Power-on clears, marker included. */
    stored = wdog_boot_account_word(1u << 0, word, &faults);
    assert(faults == 0u && stored == WDOG_FAULT_MAGIC);
    stored = wdog_boot_account_word(1u << 3, WDOG_FAULT_MAGIC | 7u, &faults);
    assert(faults == 0u);
    /* No recorded cause preserves the count; garbage word starts from 0. */
    stored = wdog_boot_account_word(0u, WDOG_FAULT_MAGIC | 4u, &faults);
    assert(faults == 4u && stored == (WDOG_FAULT_MAGIC | 4u));
    stored = wdog_boot_account_word(WDOG_SRSR_SYSRESETREQ, 0xDEADBEEFu, &faults);
    assert(faults == 1u);
    stored = wdog_boot_account_word(WDOG_SRSR_SYSRESETREQ, 0x464C5500u | 255u, &faults);
    assert(faults == 255u); /* intentional at the cap stays capped */
    stored = wdog_boot_account_word(WDOG_SRSR_RTWDOG, WDOG_FAULT_MAGIC | 255u, &faults);
    assert(faults == 255u);
}

static void classic_repage(void) {
    static const uint32_t delays[] = {2000000u, 5000000u, 10000000u, 30000000u, 60000000u};
    for (uint8_t i = 0; i < CLASSIC_REPAGE_MAX_ATTEMPTS; ++i)
        assert(classic_repage_delay_us(i) == delays[i]);
    assert(classic_repage_delay_us(CLASSIC_REPAGE_MAX_ATTEMPTS) == 0u);

    classic_repage_t s = {0};
    uint32_t now = 1000000u;
    for (uint8_t i = 0; i < CLASSIC_REPAGE_MAX_ATTEMPTS; ++i) {
        assert(classic_repage_failed(&s, now));
        assert(s.pending && s.due_us == now + delays[i]);
        assert(!classic_repage_take(&s, s.due_us - 1u));
        now = s.due_us;
        assert(classic_repage_take(&s, now));
        assert(!s.pending);
    }
    /* Budget exhausted: further failures schedule nothing. */
    assert(!classic_repage_failed(&s, now));
    assert(!s.pending);
    /* Cancel restores a fresh budget. */
    classic_repage_cancel(&s);
    assert(s.attempts == 0u);
    assert(classic_repage_failed(&s, now));
    assert(s.due_us == now + delays[0]);
    /* Superseded keeps the budget: the next failure uses the next delay. */
    classic_repage_superseded(&s);
    assert(!s.pending && s.attempts == 1u);
    assert(classic_repage_failed(&s, now));
    assert(s.due_us == now + delays[1]);

    /* Window cap: a re-page due past the window from the first failure is
     * not scheduled, even with attempts left. */
    classic_repage_cancel(&s);
    assert(classic_repage_failed(&s, 0u)); /* due 2 s */
    assert(classic_repage_take(&s, 2000000u));
    assert(classic_repage_failed(&s, 170000000u)); /* due 175 s, inside */
    assert(classic_repage_take(&s, 175000000u));
    assert(!classic_repage_failed(&s, 176000000u)); /* due 186 s, outside */
    assert(!s.pending);

    /* Wrapping clock: due time wraps, take still compares correctly. */
    classic_repage_cancel(&s);
    uint32_t start = 0xFFFFFFFFu - 1000000u;
    assert(classic_repage_failed(&s, start));
    assert(!classic_repage_take(&s, start + 1000000u));
    assert(classic_repage_take(&s, start + 2000000u));
}

static void bt_boot_retry(void) {
    assert(bt_boot_retry_delay_us(0u) == 2000000u);
    assert(bt_boot_retry_delay_us(1u) == 5000000u);
    assert(bt_boot_retry_delay_us(2u) == 15000000u);
    assert(bt_boot_retry_delay_us(3u) == 0u);

    bt_boot_retry_t s = {0};
    uint32_t now = 500000u;
    assert(bt_boot_retry_failed(&s, now, 1));
    assert(s.pending && s.due_us == now + 2000000u);
    assert(!bt_boot_retry_take(&s, s.due_us - 1u, 1)); /* too early */
    assert(!bt_boot_retry_take(&s, s.due_us, 0));      /* ineligible: deferred */
    assert(s.pending && s.retries == 0u);              /* not consumed */
    now = s.due_us + 60000000u;                        /* long wired spell */
    assert(bt_boot_retry_take(&s, now, 1));
    assert(s.retries == 1u && !s.pending);
    assert(bt_boot_retry_failed(&s, now, 0));
    assert(s.due_us == now + 5000000u);
    now = s.due_us;
    assert(bt_boot_retry_take(&s, now, 1));
    assert(bt_boot_retry_failed(&s, now, 0));
    assert(s.due_us == now + 15000000u);
    now = s.due_us;
    assert(bt_boot_retry_take(&s, now, 1));
    assert(s.retries == BT_BOOT_MAX_RETRIES);
    assert(!bt_boot_retry_failed(&s, now, 0)); /* bounded: no fourth retry */
    assert(!s.pending);
    /* A fresh caller-initiated boot re-arms; success cancels. */
    assert(bt_boot_retry_failed(&s, now, 1));
    assert(s.retries == 0u && s.due_us == now + 2000000u);
    bt_boot_retry_cancel(&s);
    assert(!s.pending && !bt_boot_retry_take(&s, now + 100000000u, 1));
}

static void led_retry(void) {
    static const uint32_t delays[] = {20000u, 40000u, 80000u, 160000u,
                                      320000u, 640000u, 1000000u, 1000000u};
    for (uint8_t i = 0; i < sizeof(delays) / sizeof(delays[0]); ++i)
        assert(led_retry_delay_us((uint8_t)(i + 1u)) == delays[i]);
    assert(led_retry_delay_us(255u) == LED_RETRY_MAX_US);

    led_retry_t s = {0};
    assert(!led_retry_waiting(&s, 0u, 0));
    led_retry_failed(&s);
    assert(s.failures == 1u && s.wait_us == 20000u);
    assert(led_retry_waiting(&s, 19999u, 0));
    assert(!led_retry_waiting(&s, 20000u, 0));
    assert(!led_retry_waiting(&s, 0u, 1)); /* forced render bypasses */
    led_retry_failed(&s);
    assert(s.wait_us == 40000u);
    assert(led_retry_waiting(&s, 20000u, 0));
    led_retry_succeeded(&s);
    assert(s.failures == 0u && s.wait_us == 0u);
    assert(!led_retry_waiting(&s, 0u, 0));
    led_retry_failed(&s);
    assert(s.wait_us == 20000u); /* backoff restarts after success */
}

int main(void) {
    sdp_gate();
    nvm_retry();
    watchdog_accounting();
    classic_repage();
    bt_boot_retry();
    led_retry();
    return 0;
}
