from growaimaster_connector import GrowAImasterClient

client = GrowAImasterClient.from_env(sqlite_path="./.data/growaimaster/connector.sqlite", require_https=False)

if __name__ == "__main__":
    print("Doctor:", client.doctor())
    status, payload = client.health()
    print("Health:", status, payload)
