from ipaddress import ip_address


class Peer:
    host = "10.0.0.1"

    def ip_address(self):
        return ip_address(self.host)


class Report:
    def sorted(self):
        return sorted([3, 1])
