// MIT License - Copyright (c) 2026 wallstop
// Full license text: https://github.com/wallstop/unity-helpers/blob/main/LICENSE

namespace WallstopStudios.UnityHelpers.Acceptance
{
    using System;
    using System.IO;
    using Core.Helper;
    using UnityEngine;

    /// <summary>Checks BrowserStorage against an owned native Editor preference domain.</summary>
    public static class BrowserStorageProbe
    {
        private const string DomainPrefix = "WuhBrowserStorage1134";
        private const string CompanyVariable = "WUH_BROWSER_STORAGE_COMPANY";
        private const string ProductVariable = "WUH_BROWSER_STORAGE_PRODUCT";
        private const string PrefsPathVariable = "WUH_BROWSER_STORAGE_PREFS_PATH";
        private const string PresentKey = nameof(PresentKey);
        private const string AbsentKey = nameof(AbsentKey);
        private const string RetainedValue = "retained 雪 😀";

        /// <summary>Seeds an existing raw key through PlayerPrefs.</summary>
        public static void Seed()
        {
            RequireOwnedDomain();
            Require(!PlayerPrefs.HasKey(PresentKey), "Seed domain already contains the raw key.");
            PlayerPrefs.SetString(PresentKey, RetainedValue);
            PlayerPrefs.Save();
            VerifyAvailable();
        }

        /// <summary>Checks that a readable store distinguishes present and absent raw keys.</summary>
        public static void VerifyAvailable()
        {
            RequireOwnedDomain();
            Require(PlayerPrefs.GetString(PresentKey) == RetainedValue, "The raw seed changed.");
            Require(!PlayerPrefs.HasKey(AbsentKey), "The missing-key control is invalid.");
            BrowserStorage storage = BrowserStorage.Unscoped;
            Require(
                storage.TryHasKey(PresentKey, out bool present) && present,
                "BrowserStorage missed a present raw key."
            );
            Require(
                storage.TryHasKey(AbsentKey, out bool absent) && !absent,
                "BrowserStorage could not distinguish a readable missing key."
            );
            Require(
                storage.TryGetString(PresentKey, out string retained) && retained == RetainedValue,
                "BrowserStorage changed the raw value."
            );
            Debug.Log("BrowserStorage native available and raw-value checks passed.");
        }

        /// <summary>Checks both raw keys after an independent access-denied witness.</summary>
        public static void VerifyDenied()
        {
            RequireOwnedDomain();
            string prefs = Environment.GetEnvironmentVariable(PrefsPathVariable);
            Require(
                !string.IsNullOrWhiteSpace(prefs) && Path.IsPathRooted(prefs),
                "The denied control requires the owned native preference file."
            );
            RequireReadDenied(prefs);
            Require(
                !ReadNativeKey(PresentKey) && !ReadNativeKey(AbsentKey),
                "The native PlayerPrefs backend can still answer from a readable cache."
            );

            BrowserStorage storage = BrowserStorage.Unscoped;
            bool presentStatus = storage.TryHasKey(PresentKey, out bool present);
            bool absentStatus = storage.TryHasKey(AbsentKey, out bool absent);
            Debug.Log(
                $"BrowserStorage denied control: presentStatus={presentStatus}, present={present}, "
                    + $"absentStatus={absentStatus}, absent={absent}."
            );
            Require(!presentStatus && !present, "Denied seeded key was reported as available.");
            Require(!absentStatus && !absent, "Denied missing key was reported as available.");
        }

        private static void RequireOwnedDomain()
        {
            string company = Environment.GetEnvironmentVariable(CompanyVariable);
            string product = Environment.GetEnvironmentVariable(ProductVariable);
            Require(
                !string.IsNullOrWhiteSpace(company)
                    && company.StartsWith(DomainPrefix, StringComparison.Ordinal)
                    && company.Length > DomainPrefix.Length
                    && string.Equals(Application.companyName, company, StringComparison.Ordinal)
                    && !string.IsNullOrWhiteSpace(product)
                    && string.Equals(Application.productName, product, StringComparison.Ordinal),
                "The Editor is outside the disposable BrowserStorage preference domain."
            );
        }

        private static void RequireReadDenied(string prefs)
        {
            try
            {
                using FileStream stream = File.Open(
                    prefs,
                    FileMode.Open,
                    FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete
                );
            }
            catch (UnauthorizedAccessException)
            {
                return;
            }
            throw new InvalidOperationException("The Editor could still open the preference file.");
        }

        private static bool ReadNativeKey(string key)
        {
            try
            {
                return PlayerPrefs.HasKey(key);
            }
            catch (UnauthorizedAccessException)
            {
                return false;
            }
        }

        private static void Require(bool condition, string message)
        {
            if (!condition)
            {
                throw new InvalidOperationException(message);
            }
        }
    }
}
